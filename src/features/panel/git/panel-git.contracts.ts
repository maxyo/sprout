import {z} from 'zod';
import {definePanelOperation} from '../panel-http-contract';

const RelativePathSchema = z.string().max(512).refine((value) => value === '' || (!value.startsWith('/') && !value.includes('\\') && value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..' && segment !== '.git')), 'Use a repository-relative path without traversal.');
const CommitSchema = z.string().regex(/^[a-f0-9]{40,64}$/u);
export const PanelGitMappingBodySchema = z.strictObject({
    expectedRevision: z.number().int().nonnegative(), connectionRef: z.string().min(1).max(256),
    repository: z.string().min(1).max(512).regex(/^[\w.-]+(?:\/[\w.-]+)*$/u),
    baseRef: z.string().min(1).max(255).refine((value) => !value.startsWith('-') && !/[\s~^:?*[\\]/u.test(value) && !value.includes('..') && !value.endsWith('/'), 'Invalid Git branch.'),
    packageDirectory: RelativePathSchema, sourceCommit: CommitSchema,
});
export const PanelGitMappingSchema = PanelGitMappingBodySchema.omit({expectedRevision: true}).extend({
    packageName: z.string(), teamId: z.string(), revision: z.number().int().positive(), updatedAt: z.iso.datetime(),
});
export const PanelGitMappingParamsSchema = z.strictObject({packageName: z.string().min(1).max(200)});
export const PanelGitDraftParamsSchema = z.strictObject({draftId: z.uuid()});
export const PanelGitPublicationParamsSchema = z.strictObject({id: z.uuid()});
export const PanelGitPublishBodySchema = z.strictObject({
    idempotencyKey: z.uuid(), expectedRevision: z.number().int().positive(), mappingRevision: z.number().int().positive(),
    title: z.string().trim().min(1).max(200), description: z.string().max(10_000).default(''),
});
export const PanelGitPublicationSchema = z.strictObject({
    id: z.uuid(), draftId: z.uuid(), draftRevision: z.number().int().positive(), packageName: z.string(), actorUserId: z.string(),
    status: z.enum(['validating', 'validated', 'commit_pending', 'committed', 'mr_pending', 'published', 'failed', 'recovery_required']),
    branch: z.string(), baseRef: z.string(), sourceCommit: CommitSchema, commitSha: CommitSchema.nullable(),
    mergeRequestUrl: z.url().nullable(), error: z.string().nullable(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export const panelGitOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/git/mappings/{packageName}', operationId: 'panelGetGitMapping', summary: 'Read the current team package GitLab mapping', params: PanelGitMappingParamsSchema, response: z.strictObject({mapping: PanelGitMappingSchema.nullable()})}),
    definePanelOperation({method: 'put', path: '/api/panel/git/mappings/{packageName}', operationId: 'panelSaveGitMapping', summary: 'Save a GitLab source mapping using an authorized connection', params: PanelGitMappingParamsSchema, body: PanelGitMappingBodySchema, response: PanelGitMappingSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/git/drafts/{draftId}/publications', operationId: 'panelListGitPublications', summary: 'List durable GitLab publications for a draft', params: PanelGitDraftParamsSchema, response: z.strictObject({items: z.array(PanelGitPublicationSchema), total: z.number().int().nonnegative()})}),
    definePanelOperation({method: 'post', path: '/api/panel/git/drafts/{draftId}/publications', operationId: 'panelPublishGitDraft', summary: 'Validate a package draft and create a GitLab branch and merge request', params: PanelGitDraftParamsSchema, body: PanelGitPublishBodySchema, response: PanelGitPublicationSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/git/publications/{id}', operationId: 'panelGetGitPublication', summary: 'Read a durable GitLab publication', params: PanelGitPublicationParamsSchema, response: PanelGitPublicationSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/git/publications/{id}/reconcile', operationId: 'panelReconcileGitPublication', summary: 'Reconcile uncertain GitLab results without repeating an uncertain write', params: PanelGitPublicationParamsSchema, response: PanelGitPublicationSchema}),
] as const;
