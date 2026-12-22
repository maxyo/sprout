export type ParsedArguments = {
    command: string;
    values: Map<string, string[]>;
    flags: Set<string>;
};

export function parseArguments(argv: string[]): ParsedArguments {
    const [command = 'help', ...rest] = argv;
    const values = new Map<string, string[]>();
    const flags = new Set<string>();
    for (let index = 0; index < rest.length; index += 1) {
        const token = rest[index];
        if (token === undefined || !token.startsWith('--')) {
            throw new Error(`Unexpected argument: ${token ?? ''}`);
        }
        const key = token.slice(2);
        const next = rest[index + 1];
        if (next === undefined || next.startsWith('--')) {
            flags.add(key);
            continue;
        }
        const existing = values.get(key) ?? [];
        existing.push(next);
        values.set(key, existing);
        index += 1;
    }
    return {command, values, flags};
}

export function valueOf(args: ParsedArguments, key: string): string | undefined {
    return args.values.get(key)?.at(-1);
}

export function valuesOf(args: ParsedArguments, key: string): string[] {
    return args.values.get(key) ?? [];
}

export function integerValue(raw: string | undefined, fallback: number, label: string): number {
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) throw new Error(`${label} must be an integer`);
    return value;
}
