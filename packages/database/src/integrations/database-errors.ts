export class DatabaseOperationError extends Error {
    constructor(operation: 'connect' | 'inspect' | 'query' | 'timeout') {
        super(operation === 'timeout'
            ? 'Database operation exceeded the configured timeout.'
            : `Database ${operation} operation failed.`);
        this.name = 'DatabaseOperationError';
    }
}

export function databaseOperationError(
    operation: 'connect' | 'inspect' | 'query',
    error: unknown,
): DatabaseOperationError {
    if (error instanceof DatabaseOperationError) return error;
    return new DatabaseOperationError(operation);
}
