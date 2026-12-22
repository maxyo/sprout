export type ParsedArguments = {
    command: string;
    values: Map<string, string[]>;
    flags: Set<string>;
};

export function parseArguments(argv: readonly string[]): ParsedArguments {
    const command = argv[0] ?? 'help';
    const values = new Map<string, string[]>();
    const flags = new Set<string>();
    for (let index = 1; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === undefined || !token.startsWith('--')) {
            throw new Error(`Unexpected argument: ${token ?? '(missing)'}`);
        }
        const key = token.slice(2);
        const next = argv[index + 1];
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
    const values = args.values.get(key);
    if (values === undefined) return undefined;
    if (values.length !== 1) throw new Error(`--${key} may be specified only once`);
    return values[0];
}

export function valuesOf(args: ParsedArguments, key: string): string[] {
    return args.values.get(key) ?? [];
}

export function integerValue(value: string | undefined, fallback: number, label: string): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed)) throw new Error(`${label} must be an integer`);
    return parsed;
}
