export type ToolTurnDirective = 'suppress_reply_on_success';

const toolTurnDirectives = new WeakMap<object, ToolTurnDirective>();

export function withToolTurnDirective<T extends object>(
    result: T,
    directive: ToolTurnDirective,
): T {
    toolTurnDirectives.set(result, directive);
    return result;
}

export function readToolTurnDirective(result: unknown): ToolTurnDirective | undefined {
    if (typeof result !== 'object' || result === null) return undefined;
    const directive = toolTurnDirectives.get(result);
    toolTurnDirectives.delete(result);
    return directive;
}

export function clearToolTurnDirective(result: unknown): void {
    if (typeof result !== 'object' || result === null) return;
    toolTurnDirectives.delete(result);
}
