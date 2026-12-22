export function workflowStorageResult(
    name: string,
    input: Record<string, unknown>,
): Record<string, unknown> | null {
    if (name === 'storage.create') {
        return {
            storage: {
                name: input.name,
                description: input.description,
                type: input.type,
                status: 'active',
            },
        };
    }
    if (name.startsWith('storage.')) return {ok: true};
    return null;
}
