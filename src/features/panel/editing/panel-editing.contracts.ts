import {z} from 'zod';
import {definePanelOperation} from '../panel-http-contract';
import {WorkflowNameSchema} from '../../workflows/engine/common';
import {MemoryCorrectInputSchema, MemoryForgetInputSchema, MemoryRememberInputSchema} from '../../memory/memory-tool-contracts';
import {MemoryNodeSchema} from '../../memory/memory.contracts';

export const PanelDocumentIdSchema = z.strictObject({id: z.uuid()});
export const PanelVersionParamsSchema = z.strictObject({id: z.uuid(), version: z.coerce.number().int().positive()});
export const PanelTeamQuerySchema = z.strictObject({teamId: z.string().min(1).max(128)});
export const PanelDraftBodySchema = z.strictObject({
    teamId: z.string().min(1).max(128),
    name: WorkflowNameSchema,
    yaml: z.string().min(1).max(262_144),
    origin: z.discriminatedUnion('type', [
        z.strictObject({type: z.literal('managed')}),
        z.strictObject({type: z.literal('package'), workflowName: WorkflowNameSchema, originalSourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional()}),
    ]).default({type: 'managed'}),
});
export const PanelDraftUpdateSchema = z.strictObject({
    expectedRevision: z.number().int().positive(),
    name: WorkflowNameSchema,
    yaml: z.string().min(1).max(262_144),
});
export const PanelDraftSchema = z.object({
    id: z.uuid(), teamId: z.string(), name: z.string(), yaml: z.string(),
    origin: PanelDraftBodySchema.shape.origin, revision: z.number().int().positive(),
    publishedVersion: z.number().int().positive().nullable(),
    createdBy: z.string(), updatedAt: z.iso.datetime(),
});
export const PanelDraftListSchema = z.object({items: z.array(PanelDraftSchema)});
export const PanelWorkflowValidationSchema = z.object({
    valid: z.boolean(), sourceDigest: z.string().nullable(),
    source: z.record(z.string(), z.json()).nullable(),
    graph: z.record(z.string(), z.json()).nullable(),
    errors: z.array(z.object({path: z.string(), message: z.string()})),
});
export const PanelPublishBodySchema = z.strictObject({expectedRevision: z.number().int().positive()});
export const PanelManagedRefSchema = z.strictObject({type: z.literal('managed'), id: z.uuid(), version: z.number().int().positive()});
export const PanelManagedVersionSchema = z.object({
    ref: PanelManagedRefSchema, executionName: z.string(), sourceDigest: z.string(),
    graphDigest: z.string(), createdAt: z.iso.datetime(), createdBy: z.string(),
    available: z.boolean(), unavailableReason: z.string().nullable(), active: z.boolean(),
});
export const PanelVersionListSchema = z.object({items: z.array(PanelManagedVersionSchema)});
export const PanelPackageSourceQuerySchema = z.strictObject({name: WorkflowNameSchema});
export const PanelPackageSourceSchema = z.object({name: z.string(), yaml: z.string(), sourceDigest: z.string(), packageName: z.string(), packageVersion: z.string(), sourcePath: z.string()});
export const PanelMemoryQuerySchema = z.strictObject({
    teamId: z.string().min(1).max(128), entity: z.string().min(1).max(128).optional(),
    includeCatalog: z.enum(['true', 'false']).default('false'),
    query: z.string().max(1000).optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
    asOf: z.string().regex(/^r1:[0-9]{16}:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u).max(64).optional(),
});
export const PanelMemoryDetailQuerySchema = z.strictObject({teamId: z.string().min(1).max(128), entity: z.string().min(1).max(128), id: z.string().min(1).max(256)});
export const PanelMemoryDetailSchema = z.object({node: MemoryNodeSchema.nullable(), neighborLimit: z.literal(100).default(100), truncated: z.boolean().default(false), neighbors: z.array(z.object({relation: z.string(), direction: z.enum(['in', 'out']), node: MemoryNodeSchema,
    data: z.record(z.string(), z.json()).optional(), evidenceStatus: z.enum(['current', 'historical', 'unbound']).optional()}))});
export const PanelMemoryAuditSchema = z.object({items: z.array(z.object({id: z.uuid(), actorUserId: z.string(), operation: z.string(), target: z.string(), status: z.string(), createdAt: z.iso.datetime(), completedAt: z.iso.datetime().nullable()}))});
export const PanelMemoryMutationSchema = z.discriminatedUnion('operation', [
    z.strictObject({operation: z.literal('correct'), teamId: z.string().min(1), input: MemoryCorrectInputSchema}),
    z.strictObject({operation: z.literal('forget'), teamId: z.string().min(1), input: MemoryForgetInputSchema.extend({expectedVersion: z.number().int().positive()})}),
    z.strictObject({operation: z.literal('remember'), teamId: z.string().min(1), input: MemoryRememberInputSchema}),
    z.strictObject({operation: z.literal('adopt'), teamId: z.string().min(1), input: z.strictObject({entity: z.enum(['OperatingRule', 'Preference']), id: z.string().min(1), expectedVersion: z.number().int().positive()})}),
]);
export const PanelMemoryResponseSchema = z.object({items: z.array(z.record(z.string(), z.json())), catalog: z.record(z.string(), z.json()).nullable()});
export const PanelMemoryMutationResultSchema = z.object({auditId: z.uuid(), result: z.json()});

export const panelEditingOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/editor/source', operationId: 'getWorkflowSource', summary: 'Read exact installed workflow source', query: PanelPackageSourceQuerySchema, response: PanelPackageSourceSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/editor/drafts', operationId: 'listWorkflowDrafts', summary: 'List team workflow drafts', query: PanelTeamQuerySchema, response: PanelDraftListSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/editor/drafts', operationId: 'createWorkflowDraft', summary: 'Create a workflow draft', body: PanelDraftBodySchema, response: PanelDraftSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/editor/drafts/{id}', operationId: 'getWorkflowDraft', summary: 'Read a workflow draft', params: PanelDocumentIdSchema, response: PanelDraftSchema}),
    definePanelOperation({method: 'patch', path: '/api/panel/editor/drafts/{id}', operationId: 'updateWorkflowDraft', summary: 'Save a workflow draft with revision checking', params: PanelDocumentIdSchema, body: PanelDraftUpdateSchema, response: PanelDraftSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/editor/drafts/{id}/validate', operationId: 'validateWorkflowDraft', summary: 'Validate draft and inspect compiled graph', params: PanelDocumentIdSchema, response: PanelWorkflowValidationSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/editor/drafts/{id}/publish', operationId: 'publishManagedWorkflow', summary: 'Publish an immutable executable local version', params: PanelDocumentIdSchema, body: PanelPublishBodySchema, response: PanelManagedVersionSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/editor/drafts/{id}/versions', operationId: 'listManagedWorkflowVersions', summary: 'Read immutable versions and availability', params: PanelDocumentIdSchema, response: PanelVersionListSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/editor/drafts/{id}/versions/{version}/activate', operationId: 'activateManagedWorkflowVersion', summary: 'Activate a retained version or roll back', params: PanelVersionParamsSchema, body: PanelPublishBodySchema, response: PanelManagedVersionSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/memory', operationId: 'listPanelMemory', summary: 'Inspect memory in an explicitly selected team', query: PanelMemoryQuerySchema, response: PanelMemoryResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/memory/detail', operationId: 'getPanelMemoryDetail', summary: 'Inspect a memory entry and its real relationships', query: PanelMemoryDetailQuerySchema, response: PanelMemoryDetailSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/memory/audit', operationId: 'getPanelMemoryAudit', summary: 'List recent human memory changes for a team', query: PanelTeamQuerySchema, response: PanelMemoryAuditSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/memory', operationId: 'mutatePanelMemory', summary: 'Apply an audited administrator memory change', body: PanelMemoryMutationSchema, response: PanelMemoryMutationResultSchema}),
] as const;
