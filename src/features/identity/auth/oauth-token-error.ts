export class OAuthTokenError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = OAuthTokenError.name;
    }
}

export function isInvalidGrantError(error: unknown): error is OAuthTokenError {
    return error instanceof OAuthTokenError && error.code === 'invalid_grant';
}
