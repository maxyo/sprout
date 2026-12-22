import {trimTrailingSlash} from './string.utils';

export function normalizeRepositoryUrl(input: string, configuredBaseUrl: string | null | undefined): string {
    const trimmed = input.trim();
    if (!trimmed) return trimmed;
    if (!configuredBaseUrl) return trimmed;

    if (!/^https?:\/\//i.test(trimmed)) return trimmed;

    let inputUrl: URL;
    let configuredUrl: URL;
    try {
        inputUrl = new URL(trimmed);
        configuredUrl = new URL(configuredBaseUrl);
    } catch {
        return trimmed;
    }

    if (inputUrl.hostname === configuredUrl.hostname) {
        return trimmed;
    }

    const newUrl = new URL(configuredUrl.href);
    newUrl.pathname = inputUrl.pathname;
    return trimTrailingSlash(newUrl.href);
}
