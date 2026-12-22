import type {Dispatcher} from 'undici';
import {describeError} from '../../../shared/utils/error-format';
import {isRecord} from '../../../shared/utils/unknown.utils';

/**
 * HTTP helpers for integration OAuth flows. `IntegrationOAuthService`
 * (GitLab/Jira/Confluence/Google) hits similar RFC 6749 endpoints — keep the
 * request/parse/error path in one place so every provider agrees on:
 *  - what counts as a "JSON-ish error response" vs a transport failure
 *  - how non-2xx codes get surfaced when the body has no `error` field
 *  - the User-Agent we send out
 */

const USER_AGENT = 'sprout/1.0';

export {isRecord};

export type OAuthPostOptions = {
    dispatcher?: Dispatcher;
    extraHeaders?: Record<string, string>;
    /** Provider label used in error messages — purely for diagnostics. */
    providerLabel?: string;
};

export async function postOAuthForm(
    url: string,
    formParams: Record<string, string>,
    opts: OAuthPostOptions = {},
): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...opts.extraHeaders,
    };

    const provider = opts.providerLabel ?? 'OAuth';
    let response: Response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers,
            body: new URLSearchParams(formParams).toString(),
            dispatcher: opts.dispatcher,
        } as RequestInit);
    } catch (error) {
        throw new Error(`${provider} POST ${url} failed: ${describeError(error)}`);
    }

    const text = await response.text();
    let decoded: unknown;
    try {
        decoded = JSON.parse(text);
    } catch {
        throw new Error(`${provider} response is not JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
    if (!isRecord(decoded)) {
        throw new Error(`${provider} response is not a JSON object (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
    const parsed: Record<string, unknown> = decoded;

    // Synthesize a structured error for non-2xx responses that didn't include
    // the standard {error, error_description} pair, so callers always get a
    // recognisable shape.
    if (!response.ok && !parsed.error) {
        parsed.error = `http_${response.status}`;
        if (!parsed.error_description) {
            parsed.error_description = text.slice(0, 200);
        }
    }
    return parsed;
}

/**
 * Resolve `expires_in` (seconds) or `expires` (epoch ms or seconds) from a
 * raw OAuth token response into an absolute Date. Returns null when the
 * provider didn't include any expiry field.
 */
export function resolveExpiresAt(response: Record<string, unknown>): Date | null {
    const expiresIn = response.expires_in;
    if (typeof expiresIn === 'number' && expiresIn > 0) {
        return new Date(Date.now() + expiresIn * 1000);
    }
    const expires = response.expires;
    if (typeof expires === 'number' && expires > 0) {
        return new Date(expires > 1e12 ? expires : expires * 1000);
    }
    return null;
}

export function buildOAuthAuthorizationUrl(
    authorizeUrl: string,
    params: Record<string, string>,
): string {
    return `${authorizeUrl}?${new URLSearchParams(params).toString()}`;
}
