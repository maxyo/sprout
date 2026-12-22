import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {McpToolContext} from '../mcp/contracts/mcp-tool.types';
import {AppConfig} from '../../platform/config/app.config';
import {Tool, ToolGroup} from '../mcp/tools/tool-group';
import {
    renderMemoryContextWithReferences,
    resolveMemoryContextBudget,
} from './retrieval/memory-context-render';
import {
    projectMemoryHits,
    projectMemoryRelations,
} from './retrieval/memory-field-projection';
import {
    MEMORY_CORRECT_TOOL_INPUT_CONTRACT_ID,
    MEMORY_CORRECT_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_CONFIRM_TOOL_INPUT_CONTRACT_ID,
    MEMORY_CONFIRM_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_FORGET_TOOL_INPUT_CONTRACT_ID,
    MEMORY_FORGET_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_RECALL_TOOL_METADATA,
    MEMORY_REMEMBER_TOOL_METADATA,
    MemoryCorrectInputSchema,
    MemoryCorrectOutputSchema,
    MemoryConfirmInputSchema,
    MemoryConfirmOutputSchema,
    MemoryForgetInputSchema,
    MemoryForgetOutputSchema,
    MemoryRecallInputSchema,
    MemoryRecallOutputSchema,
    MemoryRememberInputSchema,
    MemoryRememberOutputSchema,
} from './memory-tool-contracts';
import {MemoryService} from './memory.service';
import {
    recordMemoryRecall,
    type MemoryRecallTargetRef,
} from './telemetry/memory-run-telemetry';

export {
    MemoryCorrectInputSchema,
    MemoryCorrectOutputSchema,
    MemoryConfirmInputSchema,
    MemoryConfirmOutputSchema,
    MemoryForgetInputSchema,
    MemoryForgetOutputSchema,
    MemoryRecallInputSchema,
    MemoryRecallOutputSchema,
    MemoryRememberInputSchema,
    MemoryRememberOutputSchema,
} from './memory-tool-contracts';

@ToolGroup()
@Injectable()
export class MemoryToolGroup {
    constructor(
        private readonly memory: MemoryService,
        private readonly config: AppConfig,
    ) {}

    @Tool({...MEMORY_RECALL_TOOL_METADATA})
    async recall(
        input: z.infer<typeof MemoryRecallInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof MemoryRecallOutputSchema>> {
        const {fields, ...request} = input;
        const result = context.origin?.kind === 'workflow'
            ? await this.memory.recallForWorkflow(request, context)
            : await this.memory.recall(request, context);
        const hits = projectMemoryHits(result.hits, fields);
        const relations = projectMemoryRelations(result.relations, fields);
        const output = fitRecallOutput({
            hits,
            relations: relations ?? [],
            lifecycleMarkers: result.lifecycleMarkers,
            relationsRequested: relations !== undefined,
            contract: result.contract,
            contextMaxBytes: resolveMemoryContextBudget(
                this.config.memoryRecallContextMaxBytes,
                this.config.mcpToolResultMaxBytes,
            ),
            resultMaxBytes: this.config.mcpToolResultMaxBytes,
        });
        this.recordRecallTelemetry(input, context, output);
        return output;
    }

    /**
     * The four memory tools do not persist their request or response, so the run trace carries
     * no recall detail. This mirrors the bounded facts into the process-local telemetry sink the
     * eval overlay reads. It must never fail a tool call.
     */
    private recordRecallTelemetry(
        input: z.infer<typeof MemoryRecallInputSchema>,
        context: McpToolContext,
        output: z.infer<typeof MemoryRecallOutputSchema>,
    ): void {
        try {
            const runId = context.parentRunId;
            if (typeof runId !== 'number') return;
            const targets: readonly MemoryRecallTargetRef[] = input.anchor === undefined
                ? []
                : [{entity: input.anchor.entity, id: input.anchor.id}];
            const resolved = targets.filter((target) => output.hits.some(
                (hit) => hit.entity === target.entity && hit.id === target.id,
            ));
            const missing = targets.filter((target) => !resolved.includes(target));
            const hits: readonly MemoryRecallTargetRef[] = output.hits.map(
                (hit) => ({entity: hit.entity, id: hit.id}),
            );
            recordMemoryRecall(runId, {
                targets,
                resolved,
                missing,
                hits,
                hitCount: output.hitCount,
                relationCount: output.relations?.length ?? 0,
                omitted: output.omitted ?? {hits: 0, relations: 0, contract: false},
                bytes: {
                    response: Buffer.byteLength(JSON.stringify(output), 'utf8'),
                    budget: this.config.mcpToolResultMaxBytes,
                },
            });
        } catch {
            // Telemetry is diagnostic only.
        }
    }

    @Tool({...MEMORY_REMEMBER_TOOL_METADATA})
    async remember(
        input: z.infer<typeof MemoryRememberInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof MemoryRememberOutputSchema>> {
        const result = context.origin?.kind === 'workflow'
            ? await this.memory.rememberForWorkflow(input, context)
            : await this.memory.remember(input, context);
        return MemoryRememberOutputSchema.parse(result);
    }

    @Tool({
        name: 'memory_confirm',
        description:
            'Confirm one proposed team OperatingRule or Preference only when the current '
            + 'user message is exactly `/memory confirm <OperatingRule|Preference> <id> '
            + '<expectedVersion>`. Copy all three arguments from that command. The server '
            + 'verifies the command, canonical actor, original authorship, team subject, '
            + 'source and version; a tool call alone grants no confirmation authority.',
        input: MemoryConfirmInputSchema,
        inputContractId: MEMORY_CONFIRM_TOOL_INPUT_CONTRACT_ID,
        output: MemoryConfirmOutputSchema,
        outputContractId: MEMORY_CONFIRM_TOOL_OUTPUT_CONTRACT_ID,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        redaction: {input: ['id']},
        annotations: {readOnlyHint: false},
        visibility: {requiresUserContext: true},
    })
    async confirm(
        input: z.infer<typeof MemoryConfirmInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof MemoryConfirmOutputSchema>> {
        return MemoryConfirmOutputSchema.parse(await this.memory.confirm(input, context));
    }

    @Tool({
        name: 'memory_correct',
        description:
            'Correct one exact memory entry in the caller canonical team graph, '
            + 'optionally creating validated relations in the same transaction. '
            + 'For an immutable assertion revision, set reason=changed when a formerly true '
            + 'value changed, or reason=wrong when the previous statement was never true. '
            + 'Natural-key object metadata is updated in place while identity is unchanged. '
            + 'Supply the recalled version so concurrent corrections fail instead of '
            + 'overwriting each other.',
        input: MemoryCorrectInputSchema,
        inputContractId: MEMORY_CORRECT_TOOL_INPUT_CONTRACT_ID,
        output: MemoryCorrectOutputSchema,
        outputContractId: MEMORY_CORRECT_TOOL_OUTPUT_CONTRACT_ID,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        redaction: {input: ['id', 'data', 'relations.*.data']},
        annotations: {readOnlyHint: false},
        visibility: {requiresUserContext: true},
    })
    async correct(
        input: z.infer<typeof MemoryCorrectInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof MemoryCorrectOutputSchema>> {
        return MemoryCorrectOutputSchema.parse(await this.memory.correct(input, context));
    }

    @Tool({
        name: 'memory_forget',
        description:
            'Stop one exact memory entry from being recalled. By default this retires '
            + 'the entry from now on: it disappears from every recall, the record '
            + 'that it was once believed survives for audit, and automatic writers may '
            + 'not recreate it. Pass mode=erase to hard-delete the active row; both modes '
            + 'leave a contentless keyed tombstone, while an explicit restatement is still '
            + 'allowed to create a new record. Recorded history and backups follow separate '
            + 'retention; never promise global or permanent erasure.',
        input: MemoryForgetInputSchema,
        inputContractId: MEMORY_FORGET_TOOL_INPUT_CONTRACT_ID,
        output: MemoryForgetOutputSchema,
        outputContractId: MEMORY_FORGET_TOOL_OUTPUT_CONTRACT_ID,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        redaction: {input: ['id']},
        annotations: {readOnlyHint: false},
        visibility: {requiresUserContext: true},
    })
    async forget(
        input: z.infer<typeof MemoryForgetInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof MemoryForgetOutputSchema>> {
        return MemoryForgetOutputSchema.parse(await this.memory.forget(input, context));
    }
}

function fitRecallOutput(input: Readonly<{
    hits: readonly z.infer<typeof MemoryRecallOutputSchema>['hits'][number][];
    relations: readonly NonNullable<z.infer<typeof MemoryRecallOutputSchema>['relations']>[number][];
    lifecycleMarkers: readonly z.infer<typeof MemoryRecallOutputSchema>['lifecycleMarkers'][number][];
    relationsRequested: boolean;
    contract?: unknown;
    contextMaxBytes: number;
    resultMaxBytes: number;
}>): z.infer<typeof MemoryRecallOutputSchema> {
    const hits = [...input.hits];
    const relations = [...input.relations];
    const lifecycleMarkers = [...input.lifecycleMarkers];
    let contract = input.contract;
    let oversizedHitsChecked = false;
    for (;;) {
        const output = buildRecallOutput(
            input,
            hits,
            relations,
            lifecycleMarkers,
            contract,
        );
        if (serializedBytes(output) <= input.resultMaxBytes) {
            return output;
        }
        if (relations.length > 0) {
            removeLargestSerialized(relations);
            continue;
        }
        if (hits.length > 0) {
            if (!oversizedHitsChecked) {
                oversizedHitsChecked = true;
                const fittingHits = hits.filter((hit) => serializedBytes(buildRecallOutput(
                    input,
                    [hit],
                    [],
                    lifecycleMarkers,
                    contract,
                )) <= input.resultMaxBytes);
                if (fittingHits.length < hits.length) {
                    hits.splice(0, hits.length, ...fittingHits);
                    continue;
                }
            }
            hits.pop();
            continue;
        }
        if (contract !== undefined) {
            contract = undefined;
            continue;
        }
        if (lifecycleMarkers.length > 0) {
            lifecycleMarkers.pop();
            continue;
        }
        throw new Error('The minimum memory recall response exceeds mcp.toolResultMaxBytes.');
    }
}

function buildRecallOutput(
    input: Readonly<{
        hits: readonly z.infer<typeof MemoryRecallOutputSchema>['hits'][number][];
        relations: readonly NonNullable<z.infer<typeof MemoryRecallOutputSchema>['relations']>[number][];
        lifecycleMarkers: readonly z.infer<typeof MemoryRecallOutputSchema>['lifecycleMarkers'][number][];
        relationsRequested: boolean;
        contract?: unknown;
        contextMaxBytes: number;
    }>,
    hits: readonly z.infer<typeof MemoryRecallOutputSchema>['hits'][number][],
    relations: readonly NonNullable<z.infer<typeof MemoryRecallOutputSchema>['relations']>[number][],
    lifecycleMarkers: readonly z.infer<typeof MemoryRecallOutputSchema>['lifecycleMarkers'][number][],
    contract: unknown,
): z.infer<typeof MemoryRecallOutputSchema> {
    const omittedHits = input.hits.length - hits.length;
    const omittedRelations = input.relations.length - relations.length;
    const omittedLifecycleMarkers = input.lifecycleMarkers.length - lifecycleMarkers.length;
    const contractOmitted = input.contract !== undefined && contract === undefined;
    const context = hits.length === 0 && input.hits.length > 0 && lifecycleMarkers.length === 0
        ? {text: 'Memory entries matched but were omitted by the response byte budget.'.slice(0, input.contextMaxBytes), references: []}
        : renderMemoryContextWithReferences({hits, relations, lifecycleMarkers, maxBytes: input.contextMaxBytes});
    return MemoryRecallOutputSchema.parse({
        hits,
        ...(input.relationsRequested ? {relations} : {}),
        lifecycleMarkers,
        lifecycleMarkerCount: input.lifecycleMarkers.length,
        ...(contract === undefined ? {} : {contract}),
        contextJson: context.text,
        contextReferences: context.references,
        hitCount: input.hits.length,
        ...(omittedHits === 0
            && omittedRelations === 0
            && omittedLifecycleMarkers === 0
            && !contractOmitted
            ? {}
            : {
                omitted: {
                    hits: omittedHits,
                    relations: omittedRelations,
                    contract: contractOmitted,
                    lifecycleMarkers: omittedLifecycleMarkers,
                },
            }),
    });
}

function serializedBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function removeLargestSerialized(values: unknown[]): void {
    let largestIndex = 0;
    let largestBytes = -1;
    for (const [index, value] of values.entries()) {
        const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
        if (bytes <= largestBytes) continue;
        largestBytes = bytes;
        largestIndex = index;
    }
    values.splice(largestIndex, 1);
}
