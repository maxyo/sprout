import {RespondError} from '@slack/bolt';
import {WebAPIPlatformError, WebAPIRequestError} from '@slack/web-api';

const PERMANENT_PLATFORM_ERRORS: ReadonlySet<string> = new Set([
    'channel_not_found',
    'message_not_found',
    'cant_update_message',
    'not_in_channel',
    'is_archived',
    'chat_not_found',
    'not_agent_app',
]);

export type SlackErrorClassification = {
    message: string;
    permanent: boolean;
    kind: 'platform' | 'request' | 'respond' | 'unknown';
};

export function getSlackPlatformErrorCode(error: unknown): string | null {
    return error instanceof WebAPIPlatformError ? error.data.error : null;
}

export function classifySlackError(error: unknown): SlackErrorClassification {
    const platformCode = getSlackPlatformErrorCode(error);
    if (platformCode) {
        return {
            message: `Slack platform error: ${platformCode}`,
            permanent: PERMANENT_PLATFORM_ERRORS.has(platformCode),
            kind: 'platform',
        };
    }
    if (error instanceof WebAPIRequestError) {
        return {
            message: `Slack request error: ${error.original.message}`,
            permanent: false,
            kind: 'request',
        };
    }
    if (error instanceof RespondError) {
        return {
            message: `Slack respond error: HTTP ${error.statusCode}`,
            permanent: error.statusCode >= 400
                && error.statusCode < 500
                && error.statusCode !== 408
                && error.statusCode !== 429,
            kind: 'respond',
        };
    }
    return {
        message: error instanceof Error ? error.message : String(error),
        permanent: false,
        kind: 'unknown',
    };
}
