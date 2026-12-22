export class DatabaseResetRequiredError extends Error {
    readonly code = 'database_reset_required' as const;

    constructor(tableNames: readonly string[]) {
        super(`Database reset is required before starting Sprout. Legacy application tables found: ${tableNames.join(', ')}.`);
        this.name = DatabaseResetRequiredError.name;
    }
}
