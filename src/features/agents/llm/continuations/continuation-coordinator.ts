import {StaleSessionError} from '../contracts/executor.errors';
import {
  ContinuationBindingSchema,
  ContinuationDigestSchema,
  ContinuationIdSchema,
  ContinuationOutcomeSchema,
  ContinuationRequestSchema,
  type ContinuationBinding,
  type ContinuationOutcome,
  type ContinuationRequest,
} from './continuation.contracts';
import {
  LlmContinuationResultSnapshotSchema,
  type LlmContinuationResultSnapshot,
} from '../sessions/llm-continuation.types';

export class ContinuationContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContinuationContractError';
  }
}

export class ContinuationSourceUnavailableError extends StaleSessionError {
  readonly beforeDispatch = true;

  constructor(message: string, sourceContinuationId: string) {
    super(message, sourceContinuationId);
    this.name = 'ContinuationSourceUnavailableError';
  }
}

export type ContinuationResultLike = {
  continuation?: ContinuationOutcome;
  sessionId: string | null;
};

export class ContinuationCoordinator {
  resolveBinding(
    binding: ContinuationBinding | undefined,
    workflowExecution: boolean,
  ): ContinuationBinding {
    const resolved = binding === undefined
      ? {
          usage: workflowExecution ? 'workflow' as const : 'interactive' as const,
          bindingDigest: null,
        }
      : ContinuationBindingSchema.parse(binding);
    const invalidUsage = workflowExecution
      ? resolved.usage !== 'workflow'
      : resolved.usage === 'workflow';
    if (invalidUsage) {
      throw new ContinuationContractError(
        `Continuation usage "${resolved.usage}" does not match the execution context.`,
      );
    }
    return resolved;
  }

  assertBindingSupportsRequest(
    request: ContinuationRequest,
    binding: ContinuationBinding,
  ): void {
    if (
      request.kind !== 'disabled'
      && binding.usage !== 'interactive'
      && binding.bindingDigest === null
    ) {
      throw new ContinuationContractError(
        `Active ${binding.usage} continuation requires an exact binding digest.`,
      );
    }
  }

  resolveRequest(input: {
    continuation?: ContinuationRequest;
    sessionId?: string | null;
  }): ContinuationRequest {
    const explicit = input.continuation === undefined
      ? undefined
      : ContinuationRequestSchema.parse(input.continuation);
    if (explicit) {
      this.assertLegacyAliasMatchesRequest(explicit, input.sessionId);
      return explicit;
    }
    const sourceContinuationId = normalizeId(input.sessionId);
    return sourceContinuationId
      ? {kind: 'branch', sourceContinuationId, policy: 'prefer'}
      : {kind: 'fresh', policy: 'prefer'};
  }

  sourceContinuationId(request: ContinuationRequest): string | null {
    return request.kind === 'branch' ? request.sourceContinuationId : null;
  }

  usesExistingContext(request: ContinuationRequest): boolean {
    return request.kind === 'branch';
  }

  normalizeOutcome(
    request: ContinuationRequest,
    result: ContinuationResultLike,
  ): ContinuationOutcome {
    const declared = result.continuation === undefined
      ? this.inferLegacyOutcome(request, result.sessionId)
      : ContinuationOutcomeSchema.parse(result.continuation);
    this.assertOutcomeMatchesRequest(request, declared);
    const outcomeSessionId = continuationId(declared);
    if (result.sessionId !== outcomeSessionId) {
      throw new ContinuationContractError(
        'LLM executor returned inconsistent continuation and session aliases.',
      );
    }
    return declared;
  }

  assertSnapshotMatchesOutcome(
    binding: ContinuationBinding,
    outcome: ContinuationOutcome,
    snapshot: LlmContinuationResultSnapshot | undefined,
  ): void {
    const outcomeContinuationId = continuationId(outcome);
    if (outcomeContinuationId === null) {
      if (snapshot !== undefined) {
        throw new ContinuationContractError(
          'Stateless continuation execution returned a persisted snapshot.',
        );
      }
      return;
    }
    if (snapshot === undefined) {
      throw new ContinuationContractError(
        'Active continuation execution did not return its persisted snapshot.',
      );
    }
    if (!LlmContinuationResultSnapshotSchema.safeParse(snapshot).success) {
      throw new ContinuationContractError(
        'Active continuation returned an invalid persisted snapshot.',
      );
    }
    if (snapshot.id !== outcomeContinuationId) {
      throw new ContinuationContractError(
        'Continuation outcome and persisted snapshot identify different handles.',
      );
    }
    if (snapshot.usage !== binding.usage) {
      throw new ContinuationContractError(
        'Continuation snapshot usage does not match its access binding.',
      );
    }
    if (!ContinuationDigestSchema.safeParse(snapshot.stateDigest).success) {
      throw new ContinuationContractError(
        'Continuation snapshot is missing its canonical state digest.',
      );
    }
    if (
      !(snapshot.expiresAt instanceof Date)
      || !Number.isFinite(snapshot.expiresAt.getTime())
      || snapshot.expiresAt.getTime() <= Date.now()
    ) {
      throw new ContinuationContractError(
        'Continuation snapshot is not ready for a subsequent branch.',
      );
    }
  }

  canFallbackFresh(request: ContinuationRequest, error: unknown): boolean {
    return request.kind === 'branch'
      && request.policy === 'prefer'
      && error instanceof ContinuationSourceUnavailableError
      && error.sessionId === request.sourceContinuationId;
  }

  freshFallbackRequest(): ContinuationRequest {
    return {kind: 'fresh', policy: 'prefer'};
  }

  private assertLegacyAliasMatchesRequest(
    request: ContinuationRequest,
    sessionId: string | null | undefined,
  ): void {
    if (sessionId === undefined) return;
    const normalized = normalizeId(sessionId);
    if (request.kind === 'branch') {
      if (normalized !== request.sourceContinuationId) {
        throw new ContinuationContractError(
          'Continuation branch source does not match the legacy session alias.',
        );
      }
      return;
    }
    if (normalized !== null) {
      throw new ContinuationContractError(
        `Continuation request "${request.kind}" cannot include a source session alias.`,
      );
    }
  }

  private inferLegacyOutcome(
    request: ContinuationRequest,
    sessionId: string | null,
  ): ContinuationOutcome {
    const normalized = normalizeId(sessionId);
    if (request.kind === 'disabled') {
      if (normalized !== null) {
        throw new ContinuationContractError(
          'Disabled continuation returned a persisted session handle.',
        );
      }
      return {kind: 'none'};
    }
    if (request.kind === 'branch') {
      throw new ContinuationContractError(
        'Branch execution must declare its actual continuation lineage.',
      );
    }
    if (normalized === null) {
      throw new ContinuationContractError(
        'Fresh continuation did not return a persisted session handle.',
      );
    }
    return {kind: 'fresh', continuationId: normalized};
  }

  private assertOutcomeMatchesRequest(
    request: ContinuationRequest,
    outcome: ContinuationOutcome,
  ): void {
    if (request.kind === 'disabled') {
      if (outcome.kind !== 'none') {
        throw new ContinuationContractError(
          'Disabled continuation execution must not persist a continuation.',
        );
      }
      return;
    }
    if (request.kind === 'fresh') {
      if (outcome.kind === 'fresh') return;
      throw new ContinuationContractError(
        'Fresh continuation execution returned an incompatible outcome.',
      );
    }
    if (outcome.kind !== 'branched') {
      throw new ContinuationContractError(
        'Branch continuation execution returned an incompatible outcome.',
      );
    }
    if (outcome.sourceContinuationId !== request.sourceContinuationId) {
      throw new ContinuationContractError(
        'Branch continuation outcome does not match the requested source.',
      );
    }
    if (outcome.continuationId === request.sourceContinuationId) {
      throw new ContinuationContractError(
        'Branch continuation must create a distinct child handle.',
      );
    }
  }
}

export function continuationId(outcome: ContinuationOutcome): string | null {
  return outcome.kind === 'none' ? null : outcome.continuationId;
}

function normalizeId(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) return null;
  const parsed = ContinuationIdSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new ContinuationContractError('Continuation handle is invalid.');
  }
  return parsed.data;
}
