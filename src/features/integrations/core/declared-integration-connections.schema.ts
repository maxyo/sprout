import {IntegrationProviderIdSchema} from '@sprout/sdk';
import {z} from 'zod';

export const DECLARED_CONNECTION_REF_PREFIX = 'declared:';

const JsonRecordSchema = z.record(z.string().min(1).max(128), z.unknown());

export const DeclaredIntegrationConnectionSchema = z.object({
    provider: IntegrationProviderIdSchema,
    alias: z.string().trim().min(1).max(128).default('declared'),
    scope: z.object({
        kind: z.enum(['user', 'team']),
        id: z.string().trim().min(1).max(128),
    }).strict(),
    capabilities: z.array(z.string().trim().min(1).max(128)).max(128).default([]),
    grants: z.object({
        allowedUserIds: z.array(z.string().trim().min(1).max(128)).max(256).default([]),
        allowedWorkflowNames: z.array(z.string().trim().min(1).max(200)).max(256).default([]),
    }).strict().default({allowedUserIds: [], allowedWorkflowNames: []}),
    config: JsonRecordSchema,
    credential: JsonRecordSchema,
}).strict();

export const DeclaredIntegrationConnectionsSchema = z
    .array(DeclaredIntegrationConnectionSchema)
    .max(256)
    .superRefine((connections, ctx) => {
        const seen = new Set<string>();
        for (const connection of connections) {
            const key = declaredConnectionRef(connection);
            if (seen.has(key)) {
                ctx.addIssue({
                    code: 'custom',
                    message: `Declared integration connection "${key}" is not unique.`,
                });
            }
            seen.add(key);
        }
    });

export type DeclaredIntegrationConnection = z.infer<typeof DeclaredIntegrationConnectionSchema>;

export function parseDeclaredIntegrationConnections(
    raw: string,
): DeclaredIntegrationConnection[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw) as unknown;
    } catch {
        throw new Error('integrations.connections must be valid JSON.');
    }
    const result = DeclaredIntegrationConnectionsSchema.safeParse(parsed);
    if (!result.success) {
        throw new Error(
            'integrations.connections is invalid: '
            + result.error.issues.map((issue) =>
                `${issue.path.join('.') || '<root>'}: ${issue.message}`
            ).join('; '),
        );
    }
    return result.data;
}

export function declaredConnectionRef(
    connection: Pick<DeclaredIntegrationConnection, 'provider' | 'alias' | 'scope'>,
): string {
    return `${DECLARED_CONNECTION_REF_PREFIX}${connection.provider}:`
        + `${connection.scope.kind}:${connection.scope.id}:${connection.alias.toLowerCase()}`;
}

export function isDeclaredConnectionRef(connectionRef: string): boolean {
    return connectionRef.startsWith(DECLARED_CONNECTION_REF_PREFIX);
}
