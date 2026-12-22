import type {
    WorkflowScriptTypeEnvironmentDescriptor,
} from './engine/workflow-script-type-environment';

export type WorkflowScriptFieldView = Readonly<{
    name: string;
    type: string;
    display: string;
}>;

/**
 * Renders the compiler's SCRIPT type names back into something an author can read:
 * a contract id where the type came from a contract, an inline field summary
 * where it is synthetic.
 */
export type WorkflowScriptTypeView = Readonly<{
    /** Contract id behind a SCRIPT type name, when the type came from a contract. */
    contractIdOf: (scriptType: string) => string | null;
    /** Top-level fields of a named type, or `null` when it has none. */
    fieldsOf: (scriptType: string) => readonly WorkflowScriptFieldView[] | null;
    /** One-line label: contract id, `{a: …, b: …}` summary, or the raw type. */
    describe: (scriptType: string) => string;
    /** Multi-line expansion, bounded by `depth`. */
    expand: (scriptType: string, depth: number, indent: string) => readonly string[];
}>;

const MAX_INLINE_FIELDS = 6;

export function createWorkflowScriptTypeView(
    environment: WorkflowScriptTypeEnvironmentDescriptor,
): WorkflowScriptTypeView {
    const fieldsByType = new Map(environment.namedTypes.map((namedType) => [
        namedType.name,
        Object.entries(namedType.fields).map(([name, declaration]) => ({
            name,
            type: declaration,
        })),
    ]));
    const contractByType = new Map<string, string>();
    for (const binding of environment.contractBindings) {
        if (!contractByType.has(binding.scriptType)) {
            contractByType.set(binding.scriptType, binding.contractId);
        }
    }

    const contractIdOf = (scriptType: string): string | null =>
        contractByType.get(scriptType) ?? null;

    const describe = (scriptType: string): string => {
        const contractId = contractIdOf(scriptType);
        if (contractId !== null) return contractId;
        const fields = fieldsByType.get(scriptType);
        if (fields === undefined) {
            return shortTypeLabel(scriptType, contractIdOf, fieldsByType);
        }
        if (fields.length === 0) return '{}';
        const shown = fields.slice(0, MAX_INLINE_FIELDS)
            .map((field) => `${field.name}: ${shortTypeLabel(field.type, contractIdOf, fieldsByType)}`);
        const overflow = fields.length > MAX_INLINE_FIELDS
            ? `, …${fields.length - MAX_INLINE_FIELDS} more`
            : '';
        return `{${shown.join(', ')}${overflow}}`;
    };

    const fieldsOf = (scriptType: string): readonly WorkflowScriptFieldView[] | null => {
        const fields = fieldsByType.get(scriptType);
        if (fields === undefined) return null;
        return fields.map((field) => Object.freeze({
            name: field.name,
            type: field.type,
            display: describe(field.type),
        }));
    };

    /**
     * The label used while expanding: the nested lines carry the detail, so a
     * field only needs its contract id or a structure marker here.
     */
    const outline = (scriptType: string): string => {
        const contractId = contractIdOf(scriptType);
        if (contractId !== null) return contractId;
        return fieldsByType.has(scriptType)
            ? '{…}'
            : shortTypeLabel(scriptType, contractIdOf, fieldsByType);
    };

    const expand = (
        scriptType: string,
        depth: number,
        indent: string,
    ): readonly string[] => {
        const lines: string[] = [];
        const walk = (type: string, level: number, prefix: string, seen: ReadonlySet<string>): void => {
            if (level > depth) return;
            const fields = fieldsByType.get(type);
            if (fields === undefined) return;
            for (const field of fields) {
                const elementTypes = namedTypeTokens(field.type, fieldsByType);
                lines.push(`${prefix}${field.name}: ${outline(field.type)}`);
                for (const elementType of elementTypes) {
                    if (seen.has(elementType)) continue;
                    walk(
                        elementType,
                        level + 1,
                        `${prefix}${indent}`,
                        new Set([...seen, elementType]),
                    );
                }
            }
        };
        walk(scriptType, 1, indent, new Set([scriptType]));
        return lines;
    };

    return Object.freeze({contractIdOf, fieldsOf, describe, expand});
}

function shortTypeLabel(
    type: string,
    contractIdOf: (scriptType: string) => string | null,
    fieldsByType: ReadonlyMap<string, readonly {name: string}[]>,
): string {
    const contractId = contractIdOf(type);
    if (contractId !== null) return contractShortName(contractId);
    if (fieldsByType.has(type)) return '{…}';
    // A parameterized type such as `Array<SproutContract_…>`: the opaque
    // generated name says nothing, so collapse it to a structure marker.
    return type.replace(/[A-Za-z_][A-Za-z0-9_.]*/gu, (token) =>
        fieldsByType.has(token)
            ? contractShortNameOr(contractIdOf(token), '{…}')
            : token
    );
}

function contractShortNameOr(contractId: string | null, fallback: string): string {
    return contractId === null ? fallback : contractShortName(contractId);
}

/** `sprout://contracts/review-input` reads better as `review-input` inline. */
export function contractShortName(contractId: string): string {
    const separator = contractId.lastIndexOf('/');
    return separator < 0 ? contractId : contractId.slice(separator + 1);
}

function namedTypeTokens(
    type: string,
    fieldsByType: ReadonlyMap<string, unknown>,
): readonly string[] {
    return [...new Set(type.match(/[A-Za-z_][A-Za-z0-9_.]*/gu) ?? [])]
        .filter((token) => fieldsByType.has(token));
}

