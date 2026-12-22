import {trimTrailingSlash} from './string.utils';

export type NormalizeRepositoryOptions = {
    required?: boolean;
    requiredMessage?: string;
};

export function normalizeRepository(
    repository: string | null | undefined,
    options: NormalizeRepositoryOptions = {},
): string {
    const normalized = normalizeRepositoryInternal(repository);
    if (!normalized && options.required) {
        throw new Error(options.requiredMessage ?? 'Repository is required.');
    }
    return normalized;
}

function normalizeRepositoryInternal(repository: string | null | undefined): string {
    const trimmed = typeof repository === 'string' ? repository.trim() : '';
    if (!trimmed) {
        return '';
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        try {
            return stripRepositorySuffixes(new URL(trimmed).pathname);
        } catch {
            return stripRepositorySuffixes(trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''));
        }
    }

    if (trimmed.startsWith('git@')) {
        const separator = trimmed.indexOf(':');
        const pathPart = separator >= 0 ? trimmed.slice(separator + 1) : trimmed;
        return stripRepositorySuffixes(pathPart);
    }

    return stripRepositorySuffixes(trimmed);
}

function stripRepositorySuffixes(value: string): string {
    const normalized = trimTrailingSlash(value.trim()).replace(/^\/+/, '');
    return stripGitLabWebRoute(stripUrlDecorators(normalized)).replace(/\.git$/i, '').toLowerCase();
}

function stripGitLabWebRoute(value: string): string {
    const marker = '/-/';
    const markerIndex = value.indexOf(marker);
    return markerIndex >= 0 ? value.slice(0, markerIndex) : value;
}

function stripUrlDecorators(value: string): string {
    const decoratorIndex = value.search(/[?#]/);
    return decoratorIndex >= 0 ? value.slice(0, decoratorIndex) : value;
}
