import type {
    renderMermaidASCII,
    renderMermaidSVGAsync,
} from 'beautiful-mermaid' with {"resolution-mode": "import"};
import {Injectable} from '@nestjs/common';
import {outlineMermaid} from '@sprout/core/domain';

export const DIAGRAM_RENDERER = 'beautiful-mermaid';
export const MAX_RENDERED_DIAGRAM_BYTES = 512 * 1024;
export const MAX_ASCII_PREVIEW_LENGTH = 6_000;
const RENDER_TIMEOUT_MS = 15_000;
const MAX_ERROR_LENGTH = 2_000;
const MAX_VARIABLE_DEPTH = 16;
const DIAGRAM_COLORS = {bg: '#FFFFFF', fg: '#27272A'} as const;

export type DiagramRenderFailureReason = 'syntax' | 'unavailable' | 'too_large';

export type DiagramRenderResult =
    | Readonly<{ok: true; svg: string}>
    | Readonly<{ok: false; reason: DiagramRenderFailureReason; error: string}>;

type MermaidModule = Readonly<{
    renderMermaidSVGAsync: typeof renderMermaidSVGAsync;
    renderMermaidASCII: typeof renderMermaidASCII;
}>;

// eslint-disable-next-line @typescript-eslint/no-implied-eval -- keeps native import() intact in CommonJS consumers
const importEsmModule = Function(
    'specifier',
    'return import(specifier)',
) as (specifier: string) => Promise<unknown>;

let mermaidModule: Promise<MermaidModule> | undefined;

@Injectable()
export class ConfluenceDiagramRendererService {
    public async renderMermaidSvg(
        mermaid: string,
        signal?: AbortSignal,
    ): Promise<DiagramRenderResult> {
        const structureError = mermaidStructureError(mermaid);
        if (structureError !== null) return {ok: false, reason: 'syntax', error: structureError};
        let renderer: MermaidModule;
        try {
            renderer = await loadMermaidModule();
        } catch (error) {
            return failure('unavailable', `Diagram renderer failed to load: ${errorMessage(error)}`);
        }
        let raw: string;
        try {
            raw = await withTimeout(
                renderer.renderMermaidSVGAsync(mermaid, DIAGRAM_COLORS),
                RENDER_TIMEOUT_MS,
                signal,
            );
        } catch (error) {
            if (signal?.aborted === true) throw error;
            if (error instanceof RenderTimeoutError) return failure('unavailable', error.message);
            return failure('syntax', errorMessage(error));
        }
        let svg: string;
        try {
            svg = selfContainedSvg(raw);
        } catch (error) {
            return failure('unavailable', errorMessage(error));
        }
        if (Buffer.byteLength(svg, 'utf8') > MAX_RENDERED_DIAGRAM_BYTES) {
            return failure('too_large', `Rendered diagram exceeds ${MAX_RENDERED_DIAGRAM_BYTES} bytes.`);
        }
        return {ok: true, svg};
    }

    public async renderMermaidAscii(mermaid: string): Promise<string | null> {
        if (mermaidStructureError(mermaid) !== null) return null;
        try {
            const renderer = await loadMermaidModule();
            const text = renderer.renderMermaidASCII(mermaid, {colorMode: 'none'})
                .replace(/[ \t]+$/gmu, '')
                .replace(/^\n+|\n+$/gu, '');
            return text.length === 0 || text.length > MAX_ASCII_PREVIEW_LENGTH ? null : text;
        } catch {
            return null;
        }
    }
}

export function mermaidStructureError(mermaid: string): string | null {
    const outline = outlineMermaid(mermaid);
    if (outline.dialect === null || outline.structureErrors.length > 0) {
        return boundedError(outline.structureErrors.join('; ')
            || `Unsupported Mermaid diagram header "${outline.header ?? ''}".`);
    }
    return null;
}

/**
 * Confluence shows the attachment through `<img>`: external resources are not
 * loaded and the page stylesheet does not reach the SVG, so fonts imports are
 * dropped and every CSS custom property is replaced by its concrete colour.
 */
export function selfContainedSvg(svg: string): string {
    if (!/^\s*<svg[\s>]/u.test(svg)) throw new Error('Diagram renderer returned a body that is not SVG.');
    const definitions = new Map<string, string>();
    const declaration = /(--[\w-]+)\s*:\s*([^;"]+?)\s*(?:;|(?="))/gu;
    const rootStyle = /^\s*<svg\b[^>]*\bstyle="([^"]*)"/u.exec(svg)?.[1] ?? '';
    const styleBlocks = [...svg.matchAll(/<style>([\s\S]*?)<\/style>/gu)].map((match) => match[1] ?? '');
    for (const source of [rootStyle, ...styleBlocks]) {
        for (const [, name, value] of source.matchAll(declaration)) {
            if (name !== undefined && value !== undefined) definitions.set(name, value);
        }
    }
    const resolved = svg
        .replace(/^[ \t]*@import\s+url\([^)]*\)\s*;[ \t]*\r?\n?/gmu, '')
        .replace(/<style>([\s\S]*?)<\/style>/gu, (_block, css: string) => `<style>${css
            .replace(/\/\*[\s\S]*?\*\//gu, '')
            .replace(/^[ \t]*--[\w-]+\s*:[^;]*;[ \t]*\r?\n?/gmu, '')
            .replace(/[ \t]*svg\s*\{\s*\}[ \t]*\r?\n?/gu, '')}</style>`)
        .replace(/^(\s*<svg\b[^>]*\bstyle=")([^"]*)"/u, (_tag, prefix: string, style: string) =>
            `${prefix}${style.replace(/--[\w-]+\s*:[^;]*;?/gu, '')}"`);
    const output = substituteVariables(resolved, definitions, 0);
    if (/var\(\s*--|color-mix\(|@import/u.test(output)) {
        throw new Error('Rendered diagram depends on styles outside the SVG.');
    }
    return output;
}

function substituteVariables(
    text: string,
    definitions: ReadonlyMap<string, string>,
    depth: number,
): string {
    if (depth > MAX_VARIABLE_DEPTH) throw new Error('Rendered diagram nests CSS variables too deeply.');
    let output = '';
    let cursor = 0;
    for (;;) {
        const start = text.indexOf('var(', cursor);
        if (start < 0) break;
        const end = closingParenthesis(text, start + 'var('.length);
        const body = text.slice(start + 'var('.length, end);
        const comma = body.indexOf(',');
        const name = (comma < 0 ? body : body.slice(0, comma)).trim();
        const fallback = comma < 0 ? null : body.slice(comma + 1).trim();
        const value = definitions.get(name) ?? fallback;
        if (value === null) throw new Error(`Rendered diagram uses undefined CSS variable ${name}.`);
        output += text.slice(cursor, start) + substituteVariables(value, definitions, depth + 1);
        cursor = end + 1;
    }
    return mixColors(output + text.slice(cursor));
}

function closingParenthesis(text: string, from: number): number {
    let depth = 1;
    for (let index = from; index < text.length; index += 1) {
        if (text[index] === '(') depth += 1;
        if (text[index] === ')') depth -= 1;
        if (depth === 0) return index;
    }
    throw new Error('Rendered diagram contains an unterminated CSS function.');
}

function mixColors(text: string): string {
    return text.replace(
        /color-mix\(\s*in srgb\s*,\s*(#[0-9A-Fa-f]{3,6})\s+([\d.]+)%\s*,\s*(#[0-9A-Fa-f]{3,6})\s*\)/gu,
        (_match, first: string, percent: string, second: string) => {
            const weight = Number(percent) / 100;
            const a = rgb(first);
            const b = rgb(second);
            return `#${a.map((channel, index) =>
                Math.round(channel * weight + (b[index] ?? 0) * (1 - weight))
                    .toString(16)
                    .padStart(2, '0'),
            ).join('')}`;
        },
    );
}

function rgb(hex: string): number[] {
    const digits = hex.slice(1);
    const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits;
    return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16));
}

class RenderTimeoutError extends Error {}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => reject(new RenderTimeoutError(`Diagram rendering exceeded ${timeoutMs} ms.`)),
            timeoutMs,
        );
        onAbort = () => reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted.'));
        signal?.addEventListener('abort', onAbort, {once: true});
    });
    try {
        return await Promise.race([work, guard]);
    } finally {
        clearTimeout(timer);
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
}

function isMermaidModule(value: unknown): value is MermaidModule {
    return value !== null
        && typeof value === 'object'
        && 'renderMermaidSVGAsync' in value
        && typeof value.renderMermaidSVGAsync === 'function'
        && 'renderMermaidASCII' in value
        && typeof value.renderMermaidASCII === 'function';
}

function loadMermaidModule(): Promise<MermaidModule> {
    if (mermaidModule !== undefined) return mermaidModule;
    const loading = importEsmModule('beautiful-mermaid').then((loaded) => {
        if (!isMermaidModule(loaded)) {
            throw new Error('beautiful-mermaid did not expose the expected renderers.');
        }
        return loaded;
    });
    mermaidModule = loading;
    loading.catch(() => {
        if (mermaidModule === loading) mermaidModule = undefined;
    });
    return loading;
}

function failure(reason: DiagramRenderFailureReason, error: string): DiagramRenderResult {
    return {ok: false, reason, error: boundedError(error)};
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error';
}

function boundedError(value: string): string {
    const text = value.replace(/\s+/gu, ' ').trim();
    return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}
