import {Injectable, Logger, Optional} from '@nestjs/common';
import type {ConversationAgentInput, ConversationMessage} from '../contracts/agent.types';
import type {Issue, RunScopeSource} from '../../../shared/contracts/app.types';
import type {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {AppConfig} from '../../../platform/config/app.config';
import {toErrorMessage} from '../../../shared/utils/error-format';
import {TeamPromptsService} from './team-prompts.service';
import {LlmSessionService} from '../llm/llm-session.service';
import {
  resolveDefaultJiraScopeId,
  resolveRunScope as resolvePromptScope,
} from '../runtime/scope.utils';
import {
  MemoryService,
  type MemoryPendingReviewConfirmation,
} from '../../memory/memory.service';
import {MemoryUnavailableError} from '../../memory/memory.contracts';
import {AgentConfigService} from '../../agent-configs/agent-config.service';
import {
  MEMORY_CONTEXT_ENTITIES,
  MEMORY_CONTEXT_MAX_BYTES,
  type MemoryPreparationTrace,
  type PreparedMemoryContext,
  renderMemoryContextBlockWithEntries,
  renderMemoryPreparationBlock,
} from './memory-context-block';
import {memoryPreviewTraceFields} from '../../memory/retrieval/memory-preview';
import {isMemoryContentSafe} from '../../memory/memory-privacy';
import {throwIfAborted} from '../llm/contracts/executor.errors';
import type {MemoryNode, MemorySearchHit} from '../../memory/memory.contracts';
import {
  MemoryFormationLifecycleService,
  type MemoryFormationLifecycleNotice,
} from '../../memory/formation/memory-formation-lifecycle.service';

type RunContextReader = (
  agentName: string,
  issueKey?: string,
  scopeId?: string,
  scopeSource?: RunScopeSource,
) => Promise<RunEntity | null>;

export interface PromptEnvelope {
  wrapPrompt(prompt: string): string;
}

export interface PromptBuilder extends PromptEnvelope {
  buildPrompt(issue: Issue, agentName: string, options?: BuildPromptOptions): Promise<string>;
  buildConversationPrompt(
    input: ConversationAgentInput,
    agentName: string,
    options?: BuildPromptOptions,
  ): Promise<string>;
}

export type BuildPromptOptions = {
  onMemoryPrepared?: (artifact: PreparedMemoryArtifact) => void;
  continuation?: boolean;
  scopeId?: string;
  scopeSource?: RunScopeSource;
  signal?: AbortSignal;
  includeConversationInstructions?: boolean;
  /**
   * Canonical caller identity. Team selects the physical memory graph; user is
   * retained when known so evidence can name the concrete participant.
   */
  principal?: {userId?: string; teamId?: string};
};

export type PreparedMemoryArtifact = Readonly<{text: string; references: readonly Readonly<{entity: string; id: string}>[]}>;

type PromptBodyContext = {
  issue: Issue;
  agentName: string;
  run: RunEntity | null;
};

type ConversationPromptBodyContext = {
  input: ConversationAgentInput;
  agentName: string;
  run: RunEntity | null;
};

type ConversationInstructionBodyContext = {
  input: ConversationAgentInput;
};

export const CONVERSATION_TRANSCRIPT_MAX_BYTES = 64 * 1024;
const COMPACTED_TRANSCRIPT_MARKER = `- [Conversation transcript compacted to fit ${CONVERSATION_TRANSCRIPT_MAX_BYTES} UTF-8 bytes.]`;
const TRUNCATED_MESSAGE_SUFFIX = '… [truncated to fit transcript byte limit]';
const ACTIVE_SUBJECT_CONTEXT_MAX_MESSAGES = 8;
const ACTIVE_SUBJECT_CONTEXT_MAX_BYTES = 1_000;
const ACTIVE_SUBJECT_CONTEXT_LIMIT = 4;

type MemoryPreparationLane = 'topical' | 'projection' | 'subject_context' | 'standing';

type MemoryPreparationLaneResult<T> = Readonly<
  | {value: T; failure: null}
  | {value: null; failure: string}
>;

type RecentSubjectContext = Readonly<{
  segmentsNewestFirst: readonly string[];
}>;

type SubjectRef = Readonly<{entity: string; id: string}>;

type SubjectResolution = Readonly<
  | {status: 'none' | 'blocked'; refs: readonly SubjectRef[]}
  | {status: 'resolved'; refs: readonly SubjectRef[]}
>;

@Injectable()
export class PromptsBuilderService implements PromptBuilder {
  private readonly logger = new Logger(PromptsBuilderService.name);
  private readonly runContextReader: RunContextReader;

  constructor(
    configService: AppConfig,
    sessionService: LlmSessionService,
    private readonly teamPrompts: TeamPromptsService,
    private readonly memory: MemoryService,
    private readonly agentConfigs: AgentConfigService,
    @Optional() private readonly formationLifecycle?: MemoryFormationLifecycleService,
  ) {
    this.runContextReader = (agentName, issueKey, scopeId, scopeSource) =>
      sessionService.findLatestRunContext(agentName, issueKey, scopeId, scopeSource);
  }

  getDirections(): Array<{id: string; name: string}> {
    return this.teamPrompts.getDirections();
  }

  getDirectionPrompt(directionId: string | null | undefined): string | null {
    return this.teamPrompts.getDirectionPrompt(directionId);
  }

  getDirectionLanguage(directionId: string | null | undefined): string | null {
    return this.teamPrompts.getDirectionLanguage(directionId);
  }

  wrapPrompt(prompt: string): string {
    return prompt.trim();
  }

  async buildPrompt(issue: Issue, agentName: string, options?: BuildPromptOptions): Promise<string> {
    const runScope = resolvePromptScope(issue.key, options?.scopeId, options?.scopeSource) ?? {
      scopeId: resolveDefaultJiraScopeId(issue.key),
      scopeSource: 'jira' as const,
    };
    const run = await this.readRunContextSafe(agentName, issue.key, runScope.scopeId, runScope.scopeSource);
    const prompt = buildPromptBody({
      issue,
      agentName,
      run,
    });
    return this.wrapPrompt(prompt);
  }

  async buildConversationPrompt(
    input: ConversationAgentInput,
    agentName: string,
    options?: BuildPromptOptions,
  ): Promise<string> {
    const continuation = options?.continuation ?? false;
    const runScope = resolvePromptScope(
      undefined,
      options?.scopeId ?? input.scopeId,
      options?.scopeSource ?? input.scopeSource,
    );
    const run = !continuation
      ? await this.readRunContextSafe(
        agentName,
        undefined,
        runScope?.scopeId,
        runScope?.scopeSource,
      )
      : null;
    if (continuation) {
      // Standing memory belongs on every turn, not only the first. A continuation carries
      // the earlier turns' blocks in provider history, but those are snapshots: an entry
      // written on turn three has to reach turn four, and a retired one must stop being
      // repeated. Re-rendering is what makes the block current rather than historical.
      const body = this.wrapPrompt(buildConversationContinuationPromptBody(input));
      const block = await this.buildMemoryContext(agentName, input, options);
      return joinPromptBlocks(block, body);
    }
    const prompt = buildConversationPromptBody({
      input,
      agentName,
      run,
    });
    const memoryBlock = await this.buildMemoryContext(agentName, input, options);
    const body = joinPromptBlocks(memoryBlock, prompt);

    if (options?.includeConversationInstructions === false) return body;
    return [this.buildConversationSystemPrompt(input), body]
      .filter((part) => part.length > 0)
      .join('\n\n');
  }

  /**
   * Standing memory for this caller, rendered into the per-turn body.
   *
   * Deliberately not the system prompt: that string is fingerprinted and cached by the
   * provider, and per-user content there would defeat prefix caching on every turn.
   *
   * Never fatal. An agent without a memory grant, an unavailable graph, or any other
   * failure simply produces no block — a turn must not fail because memory was slow.
   */
  async buildMemoryContext(
    agentName: string,
    input: ConversationAgentInput,
    options?: BuildPromptOptions,
  ): Promise<string | null> {
    const spec = this.agentConfigs.byName(agentName);
    if (spec?.memory === undefined || !spec.memory.read) return null;
    const prepared = spec.memory.preparation === undefined ? null : await this.prepareMemoryContext(agentName, input, options);
    const memoryBlock = prepared === null ? await this.buildLegacyStandingMemoryContext(agentName, input, options) : prepared.text;
    if (prepared?.text !== null && prepared?.text !== undefined) options?.onMemoryPrepared?.({text: prepared.text,
      references: [...prepared.trace.hits, ...prepared.trace.standingHits, ...prepared.trace.projectionHits]
        .filter((hit) => hit.included).map(({entity, id}) => ({entity, id}))});
    const reviewBlock = await this.buildPendingReviewConfirmationBlock(
      agentName,
      input,
      options,
    );
    return memoryBlock === null && reviewBlock === null
      ? null
      : joinPromptBlocks(memoryBlock, reviewBlock);
  }

  async withFormationLifecycle(
    prompt: string,
    agentName: string,
    enabled: boolean,
    options?: Pick<BuildPromptOptions, 'scopeId' | 'scopeSource'>,
  ): Promise<string> {
    if (!enabled || this.formationLifecycle === undefined) return prompt;
    const run = await this.readRunContextSafe(
      agentName,
      undefined,
      options?.scopeId,
      options?.scopeSource,
    );
    const block = await this.buildFormationLifecycleBlock(agentName, run);
    return this.wrapPrompt(joinPromptBlocks(block, prompt));
  }

  async prepareMemoryContext(
    agentName: string,
    input: ConversationAgentInput,
    options?: BuildPromptOptions,
  ): Promise<PreparedMemoryContext> {
    throwIfAborted(options?.signal);
    const spec = this.agentConfigs.byName(agentName);
    const preparation = spec?.memory?.preparation;
    if (spec?.memory === undefined || !spec.memory.read || preparation === undefined) {
      return preparedMemoryContext(null, {
        status: 'disabled',
        reason: 'memory_preparation_not_configured',
      });
    }
    const principal = options?.principal;
    if (principal?.teamId === undefined) {
      return preparedMemoryContext(preparation, {
        status: 'skipped',
        reason: 'principal_team_required',
      });
    }
    const query = resolveMemoryPreparationQuery(preparation.query, input);
    const traceQuery = query !== null && isMemoryContentSafe(query) ? query : null;
    const topicalEntities = preparation.topical.entities ?? spec.memory.entities;
    const projectionEntities = preparation.projection?.entities ?? spec.memory.entities;
    const standingEntities = preparation.standing.entities
      ?? resolveStandingEntities(spec.memory.entities);
    const context = {
      origin: {kind: 'agent' as const, agentName},
      agentName,
      teamId: principal.teamId,
      ...(principal.userId === undefined ? {} : {userId: principal.userId}),
      ...(options?.scopeId ?? input.scopeId) === undefined
        ? {}
        : {scopeId: options?.scopeId ?? input.scopeId},
      ...((options?.scopeSource ?? input.scopeSource) === undefined
        ? {}
        : {scopeSource: options?.scopeSource ?? input.scopeSource}),
      ...(options?.signal === undefined ? {} : {signal: options.signal}),
    };
    const topicalLane = query === null
      ? successfulMemoryPreparationLane<readonly MemorySearchHit[]>(Object.freeze([]))
      : this.runMemoryPreparationLane(
        agentName,
        'topical',
        options?.signal,
        () => this.memory.searchForPromptContext({
          query,
          lane: 'topical',
          detail: preparation.topical.detail,
          ...(preparation.topical.fallback === undefined
            ? {}
            : {fallback: preparation.topical.fallback}),
          ...(topicalEntities === undefined ? {} : {entities: topicalEntities}),
          limit: preparation.topical.limit,
        }, context, {signal: options?.signal}),
      );
    const projectionLane = query === null || preparation.projection === undefined
      ? successfulMemoryPreparationLane<readonly MemorySearchHit[]>(Object.freeze([]))
      : this.runMemoryPreparationLane(
        agentName,
        'projection',
        options?.signal,
        () => this.memory.searchForPromptContext({
          query,
          lane: 'projection',
          detail: preparation.projection?.detail ?? 'title',
          ...(projectionEntities === undefined ? {} : {entities: projectionEntities}),
          limit: preparation.projection?.limit ?? 1,
        }, context, {signal: options?.signal}),
      );
    const subjectContext = resolveRecentConversationSubjectContext(input);
    const subjectLookupQuery = resolveSubjectLookupQuery(query, subjectContext);
    const subjectCatalog = subjectLookupQuery === null || standingEntities.length === 0
      ? successfulMemoryPreparationLane<Awaited<ReturnType<MemoryService['listAvailableEntities']>>>([])
      : await this.runMemoryPreparationLane(agentName, 'subject_context', options?.signal,
        () => this.memory.listAvailableEntities(context));
    const allowedEntities = spec.memory.entities;
    const subjectFields = new Map((subjectCatalog.value ?? []).flatMap((entity) =>
      entity.contextSubject === undefined || !isMemoryEntityAllowed(allowedEntities, entity.entity)
        ? [] : [[entity.entity, entity.contextSubject] as const]));
    const shouldResolveSubjectContext = subjectLookupQuery !== null
      && standingEntities.length > 0 && subjectFields.size > 0;
    const subjectContextLookup = !shouldResolveSubjectContext
      ? successfulMemoryPreparationLane<readonly MemorySearchHit[]>(Object.freeze([]))
      : this.runMemoryPreparationLane(
        agentName,
        'subject_context',
        options?.signal,
        () => this.memory.searchForSubjectContext({
          query: subjectLookupQuery,
          entities: [...subjectFields.keys()],
          limit: ACTIVE_SUBJECT_CONTEXT_LIMIT + 1,
        }, context),
      );
    const [topicalResult, projectionResult, subjectContextResult] = await Promise.all([
      topicalLane,
      projectionLane,
      subjectContextLookup,
    ]);
    const topicalHits = topicalResult.value ?? Object.freeze([]);
    const projectionHits = projectionResult.value ?? Object.freeze([]);
    const subjectContextHits = subjectContextResult.value ?? Object.freeze([]);
    const subjectContextSaturated = subjectContextHits.length > ACTIVE_SUBJECT_CONTEXT_LIMIT;
    const subjectCandidates = collectSubjectCandidates([
      ...topicalHits,
      ...projectionHits,
      ...subjectContextHits,
    ], subjectFields);
    const currentSubjectResolution = resolveSubjectSegment(query, subjectCandidates);
    const activeSubjects = subjectContextSaturated ? Object.freeze([]) : currentSubjectResolution.status === 'resolved'
      ? currentSubjectResolution.refs
      : currentSubjectResolution.status === 'blocked'
        ? Object.freeze([])
        : resolveRecentSubjectRefs(subjectContext, subjectCandidates, subjectContextSaturated);
    const standingResult = standingEntities.length === 0
      ? successfulMemoryPreparationLane<readonly MemoryNode[]>(Object.freeze([]))
      : await this.runMemoryPreparationLane(
        agentName,
        'standing',
        options?.signal,
        () => this.memory.listForStandingContext({
          entities: standingEntities,
          limit: preparation.standing.limit,
          detail: preparation.standing.detail,
          activeSubjects,
        }, context),
      );
    throwIfAborted(options?.signal);
    const standingEntries = standingResult.value ?? Object.freeze([]);
    const standing = renderMemoryContextBlockWithEntries(
      standingEntries,
      preparation.standing.maxBytes,
    );
    const standingCandidate = renderMemoryContextBlockWithEntries(
      standingEntries,
      Number.MAX_SAFE_INTEGER,
    );
    const standingIncludedIds = new Set(standing.includedEntries.map(memoryEntryKey));
    const topical = topicalHits.filter((hit) => !standingIncludedIds.has(memoryEntryKey(hit)));
    const projection = projectionHits.filter((hit) => !standingIncludedIds.has(memoryEntryKey(hit)));
    const rendered = renderMemoryPreparationBlock(
      topical,
      preparation.topical.maxBytes,
      'topical',
    );
    const renderedProjection = preparation.projection === undefined
      ? emptyRenderedPreparationBlock()
      : renderMemoryPreparationBlock(
        projection,
        preparation.projection.maxBytes,
        'projection',
      );
    const text = [standing.text, rendered.text, renderedProjection.text]
      .filter((part): part is string => part !== null)
      .join('\n\n') || null;
    const included = new Set(rendered.includedHits.map((hit) => `${hit.entity}\u0000${hit.id}`));
    const projectionIncluded = new Set(
      renderedProjection.includedHits.map((hit) => memoryEntryKey(hit)),
    );
    const standingTraceHits = standingEntries.map((entry) => Object.freeze({
      entity: entry.entity,
      id: entry.id,
      score: 1,
      updatedAt: entry.updatedAt,
      observedAt: entry.system.observedAt,
      data: entry.data,
      included: standingIncludedIds.has(memoryEntryKey(entry)),
    }));
    const failure = [
      topicalResult.failure,
      projectionResult.failure,
      subjectCatalog.failure,
      subjectContextResult.failure,
      standingResult.failure,
    ].find((reason): reason is string => reason !== null) ?? null;
    return Object.freeze({
      text,
      trace: Object.freeze({
        status: failure === null ? 'completed' : 'unavailable',
        source: preparation.query.source,
        query: traceQuery,
        entities: topicalEntities === undefined ? null : Object.freeze([...topicalEntities]),
        fields: memoryPreviewTraceFields(preparation.topical.detail),
        limit: preparation.topical.limit,
        maxBytes: preparation.topical.maxBytes,
        hitCount: topical.length,
        includedCount: rendered.includedHits.length,
        omittedCount: topical.length - rendered.includedHits.length,
        candidateBytes: rendered.candidateBytes,
        topicalInjectedBytes: rendered.injectedBytes,
        injectedBytes: text === null ? 0 : Buffer.byteLength(text, 'utf8'),
        hits: toSearchTraceHits(topical, included),
        standingHitCount: standingEntries.length,
        standingIncludedCount: standing.includedEntries.length,
        standingOmittedCount: standingEntries.length - standing.includedEntries.length,
        standingCandidateBytes: standingCandidate.text === null
          ? 0
          : Buffer.byteLength(standingCandidate.text, 'utf8'),
        standingInjectedBytes: standing.text === null
          ? 0
          : Buffer.byteLength(standing.text, 'utf8'),
        standingHits: Object.freeze(standingTraceHits),
        projectionHitCount: projection.length,
        projectionIncludedCount: renderedProjection.includedHits.length,
        projectionOmittedCount: projection.length - renderedProjection.includedHits.length,
        projectionCandidateBytes: renderedProjection.candidateBytes,
        projectionInjectedBytes: renderedProjection.injectedBytes,
        projectionHits: toSearchTraceHits(projection, projectionIncluded),
        reason: failure ?? (query === null ? 'current_user_message_empty' : null),
      }),
    });
  }

  private async runMemoryPreparationLane<T>(
    agentName: string,
    lane: MemoryPreparationLane,
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<MemoryPreparationLaneResult<T>> {
    try {
      const value = await operation();
      throwIfAborted(signal);
      return successfulMemoryPreparationLane(value);
    } catch (error) {
      throwIfAborted(signal);
      if (!(error instanceof MemoryUnavailableError)) {
        this.logger.warn(
          `Memory preparation ${lane} lane unavailable for ${agentName}: `
          + (error instanceof Error ? error.message : String(error)),
        );
      }
      const category = error instanceof MemoryUnavailableError
        ? 'memory_unavailable'
        : 'preparation_failed';
      return Object.freeze({value: null, failure: `${lane}_${category}`});
    }
  }

  private async buildLegacyStandingMemoryContext(
    agentName: string,
    input: ConversationAgentInput,
    options?: BuildPromptOptions,
  ): Promise<string | null> {
    throwIfAborted(options?.signal);
    const spec = this.agentConfigs.byName(agentName);
    if (spec?.memory === undefined || !spec.memory.read) return null;
    const principal = options?.principal;
    if (principal?.teamId === undefined) return null;
    const standingEntities = resolveStandingEntities(spec.memory.entities);
    if (standingEntities.length === 0) return null;
    try {
      const context = {
        origin: {kind: 'agent' as const, agentName},
        agentName,
        teamId: principal.teamId,
        ...(principal.userId === undefined ? {} : {userId: principal.userId}),
        ...(input.scopeId === undefined ? {} : {scopeId: input.scopeId}),
        ...((options?.scopeSource ?? input.scopeSource) === undefined
          ? {}
          : {scopeSource: options?.scopeSource ?? input.scopeSource}),
        ...(options?.signal === undefined ? {} : {signal: options.signal}),
      };
      const entries = await this.memory.listForStandingContext({
        entities: standingEntities,
        limit: 25,
        detail: 'summary',
      }, context);
      throwIfAborted(options?.signal);
      const rendered = renderMemoryContextBlockWithEntries(entries, MEMORY_CONTEXT_MAX_BYTES);
      if (rendered.text === null) return null;
      options?.onMemoryPrepared?.({text: rendered.text, references: rendered.includedEntries.map(({entity, id}) => ({entity, id}))});
      return rendered.text;
    } catch (error) {
      throwIfAborted(options?.signal);
      if (!(error instanceof MemoryUnavailableError)) {
        this.logger.warn(
          `Memory context unavailable for ${agentName}: `
          + (error instanceof Error ? error.message : String(error)),
        );
      }
      return null;
    }
  }

  buildConversationSystemPrompt(input: ConversationAgentInput): string {
    return this.wrapPrompt(buildConversationInstructionBody({input}));
  }

  private async readRunContextSafe(
    agentName: string,
    issueKey?: string,
    scopeId?: string,
    scopeSource?: RunScopeSource,
  ): Promise<RunEntity | null> {
    try {
      return await this.runContextReader(agentName, issueKey, scopeId, scopeSource);
    } catch (error) {
      this.logger.warn(
        `Failed to load run context for agent="${agentName}" issueKey="${issueKey ?? ''}" scopeId="${scopeId ?? ''}": ${toErrorMessage(error)}. Continuing without run context.`,
      );
      return null;
    }
  }

  private async buildFormationLifecycleBlock(
    agentName: string,
    run: RunEntity | null,
  ): Promise<string | null> {
    if (run === null || this.formationLifecycle === undefined) return null;
    try {
      const notice = await this.formationLifecycle.noticeForSourceRun(run.id);
      return notice === null ? null : renderFormationLifecycleNotice(notice);
    } catch (error) {
      this.logger.warn(
        `Failed to load memory formation lifecycle for agent="${agentName}" `
        + `sourceRunId=${run.id}: ${toErrorMessage(error)}. Continuing without lifecycle notice.`,
      );
      return null;
    }
  }

  private async buildPendingReviewConfirmationBlock(
    agentName: string,
    input: ConversationAgentInput,
    options?: BuildPromptOptions,
  ): Promise<string | null> {
    const principal = options?.principal;
    if (principal?.teamId === undefined || principal.userId === undefined) return null;
    try {
      const pending = await this.memory.listPendingReviewConfirmations({
        origin: {kind: 'agent', agentName},
        agentName,
        teamId: principal.teamId,
        userId: principal.userId,
        ...(options?.scopeId ?? input.scopeId) === undefined
          ? {}
          : {scopeId: options?.scopeId ?? input.scopeId},
        ...(options?.signal === undefined ? {} : {signal: options.signal}),
      });
      return pending.length === 0 ? null : renderPendingReviewConfirmations(pending);
    } catch (error) {
      this.logger.warn(
        `Failed to load pending memory reviews for agent="${agentName}": `
        + `${toErrorMessage(error)}. Continuing without review coordinates.`,
      );
      return null;
    }
  }

}

function joinPromptBlocks(...blocks: readonly (string | null)[]): string {
  return blocks.filter((block): block is string => block !== null && block.length > 0)
    .join('\n\n');
}

function renderPendingReviewConfirmations(
  pending: readonly MemoryPendingReviewConfirmation[],
): string {
  return [
    'Pending memory review coordinates for the current canonical user:',
    ...pending.map(({entity, id, expectedVersion}) =>
      `- /memory confirm ${entity} ${id} ${String(expectedVersion)}`),
    'These opaque coordinates contain no memory payload. Tell the current user that they may '
      + 'send one exact directive above to confirm their own proposed team memory. Never call '
      + 'memory_confirm unless that exact directive is the current user message.',
  ].join('\n');
}

function renderFormationLifecycleNotice(notice: MemoryFormationLifecycleNotice): string {
  const availableAt = notice.status === 'deferred' && notice.availableAt !== null
    ? `\n- available after: ${notice.availableAt}`
    : '';
  const explanation = notice.status === 'pending' || notice.status === 'deferred'
    ? 'The previous turn is still pending in the durable formation pipeline and has not been '
      + 'written to long-term memory yet.'
    : notice.status === 'failed'
      ? 'Automatic formation for the previous turn failed. Do not assume that its durable facts '
        + 'were written to long-term memory.'
      : 'Automatic formation did not enqueue the previous turn. Do not assume that its durable '
        + 'facts were written to long-term memory.';
  return [
    'Trusted memory lifecycle status for the previous turn:',
    `- automatic formation: ${notice.status}`,
    `- reason: ${visibleFormationReason(notice.reason)}${availableAt}`,
    explanation,
  ].join('\n');
}

function visibleFormationReason(reason: string | null): string {
  switch (reason) {
    case 'agent_not_admitted':
    case 'duplicate':
    case 'empty_turn':
    case 'formation_capacity':
    case 'formation_failed':
    case 'formation_pending':
    case 'formation_processing':
    case 'formation_retry':
    case 'memory_disabled':
    case 'no_entities':
    case 'no_writable_entities':
    case 'off':
    case 'subagent_runs_disabled':
    case 'team_required':
    case 'trivial_acknowledgement':
    case 'workflow_runs_disabled':
      return reason;
    default:
      return 'unspecified';
  }
}

function resolveStandingEntities(configuredEntities: readonly string[] | undefined): string[] {
  return configuredEntities === undefined
    ? [...MEMORY_CONTEXT_ENTITIES]
    : MEMORY_CONTEXT_ENTITIES.filter((entity) => configuredEntities.includes(entity));
}

type AgentSpec = NonNullable<ReturnType<AgentConfigService['byName']>>;
type MemoryPreparationConfig = NonNullable<NonNullable<AgentSpec['memory']>['preparation']>;

function resolveMemoryPreparationQuery(
  configured: NonNullable<MemoryPreparationConfig>['query'],
  input: ConversationAgentInput,
): string | null {
  if (configured.source === 'static') return configured.value;
  const queued = [...(input.currentMessages ?? [])]
    .reverse()
    .find((message) => message.role === 'user' && message.content.trim().length > 0);
  const current = queued
    ?? (input.currentMessage?.role === 'user' ? input.currentMessage : undefined);
  if (current === undefined) return null;
  const normalized = current.content.trim().slice(0, 1_000).trim();
  return normalized.length === 0 ? null : normalized;
}

function resolveRecentConversationSubjectContext(
  input: ConversationAgentInput,
): RecentSubjectContext | null {
  const current = new Set(resolveCurrentMessages(input));
  const currentSources = new Set(
    [...current].flatMap((message) => {
      const key = conversationMessageSourceKey(message);
      return key === null ? [] : [key];
    }),
  );
  const seenSources = new Set<string>();
  const recentNewestFirst: string[] = [];
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (message.role === 'system' || current.has(message)) continue;
    const sourceKey = conversationMessageSourceKey(message);
    if (sourceKey !== null && (currentSources.has(sourceKey) || seenSources.has(sourceKey))) continue;
    const content = message.content.trim();
    if (content.length === 0) continue;
    if (sourceKey !== null) seenSources.add(sourceKey);
    recentNewestFirst.push(content);
    if (recentNewestFirst.length >= ACTIVE_SUBJECT_CONTEXT_MAX_MESSAGES) break;
  }

  const selectedNewestFirst: string[] = [];
  let usedBytes = 0;
  for (const message of recentNewestFirst) {
    const separatorBytes = selectedNewestFirst.length === 0 ? 0 : 1;
    const availableBytes = ACTIVE_SUBJECT_CONTEXT_MAX_BYTES - usedBytes - separatorBytes;
    if (availableBytes <= 0) break;
    const content = truncateUtf8(message, availableBytes, '').trim();
    if (content.length === 0) continue;
    selectedNewestFirst.push(content);
    usedBytes += separatorBytes + Buffer.byteLength(content, 'utf8');
  }
  const summary = normalizeOptionalString(input.summary);
  if (summary !== null) {
    const separatorBytes = selectedNewestFirst.length === 0 ? 0 : 1;
    const availableBytes = ACTIVE_SUBJECT_CONTEXT_MAX_BYTES - usedBytes - separatorBytes;
    if (availableBytes > 0) {
      const bounded = truncateUtf8(summary, availableBytes, '').trim();
      if (bounded.length > 0) selectedNewestFirst.push(bounded);
    }
  }
  if (selectedNewestFirst.length === 0) return null;
  return Object.freeze({
    segmentsNewestFirst: Object.freeze(selectedNewestFirst),
  });
}

function conversationMessageSourceKey(message: ConversationMessage): string | null {
  const source = message.source;
  if (source === undefined) return null;
  return `${source.sourceType}\u0000${source.sessionId}\u0000${source.messageId}`;
}

function resolveSubjectLookupQuery(
  currentQuery: string | null,
  recent: RecentSubjectContext | null,
): string | null {
  const selected: string[] = [];
  let usedBytes = 0;
  for (const segment of [currentQuery, ...(recent?.segmentsNewestFirst ?? [])]) {
    if (segment === null) continue;
    const separatorBytes = selected.length === 0 ? 0 : 1;
    const availableBytes = ACTIVE_SUBJECT_CONTEXT_MAX_BYTES - usedBytes - separatorBytes;
    if (availableBytes <= 0) break;
    const bounded = truncateUtf8(segment, availableBytes, '').trim();
    if (bounded.length === 0) continue;
    selected.push(bounded);
    usedBytes += separatorBytes + Buffer.byteLength(bounded, 'utf8');
  }
  return selected.length === 0 ? null : selected.join('\n');
}

function isMemoryEntityAllowed(
  configuredEntities: readonly string[] | undefined,
  entity: string,
): boolean {
  return configuredEntities === undefined || configuredEntities.includes(entity);
}

type SubjectCandidate = Readonly<{
  ref: SubjectRef;
  title: string;
  labels: readonly string[];
}>;

type SubjectMentionRole = 'negative' | 'neutral' | 'target';

function collectSubjectCandidates(
  hits: readonly MemorySearchHit[],
  fields: ReadonlyMap<string, Readonly<{fields: readonly string[]; labels?: readonly string[]}>>,
): readonly SubjectCandidate[] {
  const candidates = new Map<string, SubjectCandidate>();
  for (const hit of hits) {
    const descriptor = fields.get(hit.entity);
    if (descriptor === undefined) continue;
    for (const field of descriptor.fields) {
      const value = hit.data[field];
      const values = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
      for (const name of values) {
        if (typeof name !== 'string') continue;
        const title = normalizeSubjectMention(name);
        if (title.length === 0) continue;
        candidates.set(`${hit.entity}\u0000${hit.id}\u0000${title}`, Object.freeze({
          ref: Object.freeze({entity: hit.entity, id: hit.id}), title,
          labels: (descriptor.labels ?? []).map(normalizeSubjectMention),
        }));
      }
    }
  }
  return Object.freeze([...candidates.values()]);
}

function resolveRecentSubjectRefs(
  context: RecentSubjectContext | null,
  candidates: readonly SubjectCandidate[],
  saturated: boolean,
): readonly SubjectRef[] {
  if (context === null || saturated) return Object.freeze([]);
  for (const segment of context.segmentsNewestFirst) {
    const resolution = resolveSubjectSegment(segment, candidates);
    if (resolution.status === 'resolved') return resolution.refs;
    if (resolution.status === 'blocked') return Object.freeze([]);
  }
  return Object.freeze([]);
}

function resolveSubjectSegment(
  textValue: string | null,
  candidates: readonly SubjectCandidate[],
): SubjectResolution {
  if (textValue === null || candidates.length === 0) return noSubjectResolution('none');
  const text = normalizeSubjectMention(textValue);
  const mentions = candidates.flatMap((candidate) => subjectMentions(text, candidate));
  const matches = mentions.filter((mention) => mention.typed || !mentions.some((other) =>
    other.typed && other.start === mention.start && other.end === mention.end));
  if (matches.length === 0) return noSubjectResolution('none');

  const bySubject = new Map<string, typeof matches>();
  for (const match of matches) {
    const bucket = bySubject.get(`${match.candidate.ref.entity}/${match.candidate.ref.id}`) ?? [];
    bucket.push(match);
    bySubject.set(`${match.candidate.ref.entity}/${match.candidate.ref.id}`, bucket);
  }
  const classified = [...bySubject.values()].flatMap((mentions) => {
    const explicit = mentions.some((mention) => mention.explicit);
    const role = mentions.some((mention) => mention.role === 'target')
      ? 'target'
      : mentions.every((mention) => mention.role === 'negative')
        ? 'negative'
        : 'neutral';
    const explicitContrast = bySubject.size > 1
      && role !== 'neutral'
      && hasSubjectContrastCue(text);
    if (!explicit && !explicitContrast) return [];
    return [{candidate: mentions[0].candidate, role}] as const;
  });
  if (classified.length === 0) return noSubjectResolution('none');
  if (classified.length === 1) {
    const [only] = classified;
    return only.role === 'negative'
      ? noSubjectResolution('blocked')
      : resolvedSubjects([only.candidate.ref]);
  }

  const positive = classified.filter(({role}) => role !== 'negative');
  const negative = classified.filter(({role}) => role === 'negative');
  const targets = positive.filter(({role}) => role === 'target');
  if (
    positive.length === 1
    && negative.length > 0
    && (targets.length === 1 || hasSubjectContrastCue(text))
  ) return resolvedSubjects([positive[0].candidate.ref]);
  return noSubjectResolution('blocked');
}

function subjectMentions(text: string, candidate: SubjectCandidate): readonly Readonly<{
  candidate: SubjectCandidate;
  explicit: boolean;
  role: SubjectMentionRole;
  typed: boolean;
  start: number;
  end: number;
}>[] {
  const escaped = candidate.title.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(
    `(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`,
    'gu',
  );
  const matches: Array<Readonly<{
    candidate: SubjectCandidate;
    explicit: boolean;
    role: SubjectMentionRole;
    typed: boolean;
    start: number;
    end: number;
  }>> = [];
  for (const match of text.matchAll(pattern)) {
    const leading = match[1];
    const title = match[2];
    const start = match.index + leading.length;
    const end = start + title.length;
    const role = subjectMentionRole(text, start, end);
    const typed = hasSubjectTypeLabel(text, start, candidate.labels);
    matches.push(Object.freeze({
      candidate,
      role,
      typed,
      start,
      end,
      explicit: typed || candidate.title.includes(' ')
        || candidate.title.length >= 5
        || hasStrongSubjectContextCue(text, start, end),
    }));
  }
  return matches;
}

function hasSubjectTypeLabel(text: string, start: number, labels: readonly string[]): boolean {
  const prefix = text.slice(Math.max(0, start - 100), start);
  return labels.some((label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}\\s*[:=]?\\s*["'«]?$`, 'u').test(prefix);
  });
}

function subjectMentionRole(text: string, start: number, end: number): SubjectMentionRole {
  const prefix = currentSubjectClause(text.slice(Math.max(0, start - 80), start));
  const suffix = nextSubjectClause(text.slice(end, Math.min(text.length, end + 48)));
  if (hasPostfixSubjectNegation(suffix)) return 'negative';
  const negative = lastSubjectCueIndex(prefix, SUBJECT_NEGATIVE_CUES);
  const target = lastSubjectCueIndex(prefix, SUBJECT_TARGET_CUES);
  if (target > negative) return 'target';
  return negative >= 0 || hasRussianSwitchSourceCue(prefix) ? 'negative' : 'neutral';
}

const SUBJECT_NEGATIVE_CUES = [
  'not', 'never', 'no longer', 'formerly', 'previously', 'instead of', 'rather than',
  'from', 'old', 'не', 'никогда', 'больше не', 'раньше', 'прежде', 'вместо', 'старый',
] as const;

const SUBJECT_TARGET_CUES = [
  'but', 'now', 'currently', 'instead', 'to', 'а', 'но', 'теперь', 'сейчас', 'на',
] as const;

function lastSubjectCueIndex(prefix: string, cues: readonly string[]): number {
  let latest = -1;
  for (const cue of cues) {
    const escaped = cue.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');
    const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'gu');
    for (const match of prefix.matchAll(pattern)) latest = Math.max(latest, match.index);
  }
  return latest;
}

function currentSubjectClause(value: string): string {
  const boundary = Math.max(
    value.lastIndexOf(','),
    value.lastIndexOf(';'),
    value.lastIndexOf('.'),
    value.lastIndexOf('!'),
    value.lastIndexOf('?'),
    value.lastIndexOf('\n'),
  );
  return value.slice(boundary + 1);
}

function nextSubjectClause(value: string): string {
  const boundaries = [',', ';', '.', '!', '?', '\n']
    .map((separator) => value.indexOf(separator))
    .filter((index) => index >= 0);
  return value.slice(0, boundaries.length === 0 ? undefined : Math.min(...boundaries));
}

function hasPostfixSubjectNegation(suffix: string): boolean {
  return /^\s*(?:(?:is|was|are|were)\s+)?(?:not|no longer)(?:$|[^\p{L}\p{N}])/u.test(suffix)
    || /^\s*(?:больше\s+не|не)(?:$|[^\p{L}\p{N}])/u.test(suffix);
}

function hasRussianSwitchSourceCue(prefix: string): boolean {
  return /(?:переключ\p{L}*|переш\p{L}*|переход\p{L}*)[^,;.!?\n]{0,32}\sс(?:о)?\s*$/u.test(prefix);
}

function hasStrongSubjectContextCue(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 72), start);
  const after = text.slice(end, Math.min(text.length, end + 72));
  const withoutTitle = `${before} ${after}`;
  return /(?:^|[^\p{L}\p{N}])(?:project|service|environment|channel|repo|repository|codebase|workspace|deploy(?:ment|ed|ing)?|release|rollout|branch|ticket|issue|work(?:ed|ing)?|switch(?:ed|ing)?|mov(?:e|ed|ing)|migrat(?:e|ed|ing)|continu(?:e|ed|ing)|context)(?=$|[^\p{L}\p{N}])/u
    .test(withoutTitle)
    || /(?:проект|сервис|окружени|канал|репозитор|кодовая\s+база|депло|релиз|выкат|ветк|задач|работ|переключ|переш|переход|продолж|контекст)/u
      .test(withoutTitle);
}

function hasSubjectContrastCue(text: string): boolean {
  return /(?:^|[^\p{L}\p{N}])(?:not|formerly|previously|instead|rather|from|but|now|не|раньше|прежде|вместо|теперь|сейчас|а|но)(?=$|[^\p{L}\p{N}])/u
    .test(text);
}

function noSubjectResolution(status: 'none' | 'blocked'): SubjectResolution {
  return Object.freeze({status, refs: Object.freeze([])});
}

function resolvedSubjects(
  refs: readonly SubjectRef[],
): SubjectResolution {
  return Object.freeze({status: 'resolved', refs: Object.freeze([...refs])});
}

function normalizeSubjectMention(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/gu, ' ').trim();
}

function successfulMemoryPreparationLane<T>(value: T): MemoryPreparationLaneResult<T> {
  return Object.freeze({value, failure: null});
}

function preparedMemoryContext(
  preparation: MemoryPreparationConfig | null,
  overrides: Readonly<{
    status: MemoryPreparationTrace['status'];
    reason: string;
    query?: string | null;
    entities?: readonly string[];
  }>,
): PreparedMemoryContext {
  return Object.freeze({
    text: null,
    trace: Object.freeze({
      status: overrides.status,
      source: preparation?.query.source ?? null,
      query: overrides.query ?? null,
      entities: overrides.entities === undefined ? null : Object.freeze([...overrides.entities]),
      fields: preparation === null
        ? Object.freeze([])
        : memoryPreviewTraceFields(preparation.topical.detail),
      limit: preparation?.topical.limit ?? null,
      maxBytes: preparation?.topical.maxBytes ?? null,
      hitCount: 0,
      includedCount: 0,
      omittedCount: 0,
      candidateBytes: 0,
      topicalInjectedBytes: 0,
      injectedBytes: 0,
      hits: Object.freeze([]),
      standingHitCount: 0,
      standingIncludedCount: 0,
      standingOmittedCount: 0,
      standingCandidateBytes: 0,
      standingInjectedBytes: 0,
      standingHits: Object.freeze([]),
      projectionHitCount: 0,
      projectionIncludedCount: 0,
      projectionOmittedCount: 0,
      projectionCandidateBytes: 0,
      projectionInjectedBytes: 0,
      projectionHits: Object.freeze([]),
      reason: overrides.reason,
    }),
  });
}

function memoryEntryKey(entry: Readonly<{entity: string; id: string}>): string {
  return `${entry.entity}\u0000${entry.id}`;
}

function emptyRenderedPreparationBlock(): Readonly<{
  text: null;
  includedHits: readonly MemorySearchHit[];
  candidateBytes: 0;
  injectedBytes: 0;
}> {
  return Object.freeze({
    text: null,
    includedHits: Object.freeze([]),
    candidateBytes: 0,
    injectedBytes: 0,
  });
}

function toSearchTraceHits(
  hits: readonly MemorySearchHit[],
  included: ReadonlySet<string>,
): MemoryPreparationTrace['hits'] {
  return Object.freeze(hits.map((hit) => Object.freeze({
    entity: hit.entity,
    id: hit.id,
    score: hit.score,
    updatedAt: hit.updatedAt,
    observedAt: hit.system.observedAt,
    data: hit.data,
    included: included.has(memoryEntryKey(hit)),
  })));
}

function buildPromptBody(context: PromptBodyContext): string {
  const {issue, agentName, run} = context;
  return [
    `Agent: ${agentName}`,
    '',
    'Issue context:',
    JSON.stringify(toIssueContext(issue), null, 2),
    '',
    'Run context:',
    JSON.stringify(toRunContext(run), null, 2),
  ].filter(Boolean).join('\n');
}

function toIssueContext(issue: Issue) {
  return {
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    project: issue.project,
    repository: issue.repository,
  };
}

function toRunContext(run: RunEntity | null) {
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,
    issueKey: run.issueKey,
    scopeSource: run.scopeSource,
    scopeId: run.scopeId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

function buildConversationPromptBody(context: ConversationPromptBodyContext): string {
  const {input, agentName, run} = context;
  const customPrompt = input.customPrompt?.trim();
  return [
    customPrompt ? `User's custom instructions:\n${customPrompt}` : '',
    '',
    `Agent: ${agentName}`,
    '',
    'Conversation context:',
    JSON.stringify(toConversationContext(input), null, 2),
    '',
    'Run context:',
    JSON.stringify(toRunContext(run), null, 2),
    '',
    'Conversation messages:',
    toConversationMessagesText(input.messages),
    '',
    'Attachments:',
    toAttachmentsText(input.attachments),
  ].filter(Boolean).join('\n');
}

function buildConversationInstructionBody(context: ConversationInstructionBodyContext): string {
  const {input} = context;
  const directionPrompt = input.directionPrompt?.trim();
  const responseLanguagePrompt = buildResponseLanguagePrompt(input.responseLanguage);
  const channelPrompt = resolveChannelPrompt(input);
  return [
    directionPrompt ? `Team context:\n${directionPrompt}` : '',
    responseLanguagePrompt ? `Response language:\n${responseLanguagePrompt}` : '',
    channelPrompt ? `Channel response rules:\n${channelPrompt}` : '',
  ].filter(Boolean).join('\n');
}

function buildConversationContinuationPromptBody(input: ConversationAgentInput): string {
  const currentMessages = resolveCurrentMessages(input);
  const plural = currentMessages.length > 1;
  return [
    plural
      ? `Current user messages (${currentMessages.length}, oldest first — answer all of them in one reply):`
      : 'Current user message:',
    currentMessages.length > 0
      ? currentMessages.map(toConversationMessageText).join('\n')
      : '(none)',
    input.attachments?.length ? '' : null,
    input.attachments?.length ? 'Current message attachments:' : null,
    input.attachments?.length ? toAttachmentsText(input.attachments) : null,
  ].filter((part): part is string => typeof part === 'string').join('\n');
}

function resolveCurrentMessages(input: ConversationAgentInput): readonly ConversationMessage[] {
  if (input.currentMessages && input.currentMessages.length > 0) return input.currentMessages;
  const currentMessage = input.currentMessage ?? findNewestUserMessage(input.messages);
  return currentMessage ? [currentMessage] : [];
}

function findNewestUserMessage(messages: readonly ConversationMessage[]): ConversationMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return message;
  }
  return undefined;
}

export function buildResponseLanguagePrompt(language: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(language);
  if (!normalized) return null;
  return `Write user-facing responses in ${normalized}. Keep technical identifiers, code, URLs, commands, file paths, and quoted source text in their original language.`;
}

function toConversationContext(input: ConversationAgentInput) {
  return {
    summary: normalizeOptionalString(input.summary),
    scopeSource: input.scopeSource,
    scopeId: normalizeOptionalString(input.scopeId),
    metadata: input.metadata ?? null,
  };
}

function resolveChannelPrompt(input: ConversationAgentInput): string {
  const channel = resolveConversationChannel(input);
  if (channel === 'slack') {
    return [
      'The user is reading this in Slack.',
      'Use Slack mrkdwn, not GitHub Markdown.',
      'Use *bold* for emphasis and headings, not **bold** or Markdown heading syntax.',
      'Use <https://example.com|label> links; do not use [label](url).',
      'Use short bullet lists with one item per line; avoid tables.',
      'Mention users/channels only with Slack IDs when you already have them.',
      'Use Slack date markup for scheduled times, due dates, and incident windows when you know the Unix timestamp.',
      'Escape literal <, >, and & when they are not Slack markup.',
    ].join('\n');
  }
  if (channel === 'telegram') {
    return [
      'The user is reading this in Telegram.',
      'Write plain text only.',
      'Do not use Markdown or HTML formatting markers.',
      'Do not use **bold**, _italic_, `code`, fenced code blocks, Markdown headings, tables, or [label](url) links.',
      'Use plain section titles on their own line, for example: Tools.',
      'Use short bullet lists with one item per line; the bullet character "•" is allowed.',
      'Do not use Slack mrkdwn, Slack links, Slack mentions, Slack date markup, or Block Kit terms.',
      'Keep messages short; long outputs may be split by Telegram.',
      'Use normal URLs as plain text.',
    ].join('\n');
  }
  return '';
}

function resolveConversationChannel(input: ConversationAgentInput): 'slack' | 'telegram' | null {
  const metadata = input.metadata;
  if (isRecordValue(metadata)) {
    const channel = metadata.channel;
    if (channel === 'slack' || channel === 'telegram') return channel;
  }
  if (input.scopeSource === 'slack' || input.scopeSource === 'telegram') return input.scopeSource;
  return null;
}

function toConversationMessagesText(messages: ConversationAgentInput['messages']): string {
  if (messages.length === 0) return '(none)';
  const lines = messages.map(toConversationMessageText);
  const fullTranscript = lines.join('\n');
  if (Buffer.byteLength(fullTranscript, 'utf8') <= CONVERSATION_TRANSCRIPT_MAX_BYTES) {
    return fullTranscript;
  }

  const markerBytes = Buffer.byteLength(`${COMPACTED_TRANSCRIPT_MARKER}\n`, 'utf8');
  const availableBytes = CONVERSATION_TRANSCRIPT_MAX_BYTES - markerBytes;
  const preservedNewestLines: string[] = [];
  let usedBytes = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    const separatorBytes = preservedNewestLines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (usedBytes + separatorBytes + lineBytes <= availableBytes) {
      preservedNewestLines.unshift(line);
      usedBytes += separatorBytes + lineBytes;
      continue;
    }
    if (preservedNewestLines.length === 0) {
      preservedNewestLines.push(truncateUtf8(line, availableBytes, TRUNCATED_MESSAGE_SUFFIX));
    }
    break;
  }
  return [COMPACTED_TRANSCRIPT_MARKER, ...preservedNewestLines].join('\n');
}

function toConversationMessageText(message: ConversationMessage): string {
  const content = message.content.trim();
  const author = normalizeOptionalString(message.author);
  const createdAt = normalizeOptionalString(message.createdAt);
  const prefixes = [
    message.role,
    author ? `author=${author}` : null,
    createdAt ? `at=${createdAt}` : null,
  ].filter((part): part is string => Boolean(part));
  return `- [${prefixes.join(' ')}] ${content}`;
}

function truncateUtf8(value: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (suffixBytes >= maxBytes) return Buffer.from(suffix).subarray(0, maxBytes).toString('utf8');
  const prefixLimit = maxBytes - suffixBytes;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= prefixLimit) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  if (low > 0 && isHighSurrogate(value.charCodeAt(low - 1))) low -= 1;
  return `${value.slice(0, low)}${suffix}`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF;
}

function toAttachmentsText(attachments: ConversationAgentInput['attachments']): string {
  if (!attachments || attachments.length === 0) return '(none)';
  return attachments
    .map((attachment, index) => JSON.stringify({
      index,
      id: normalizeOptionalString(attachment.id),
      name: normalizeOptionalString(attachment.name),
      contentType: normalizeOptionalString(attachment.contentType),
      url: normalizeOptionalString(attachment.url),
      text: normalizeOptionalString(attachment.text),
    }))
    .join('\n');
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
