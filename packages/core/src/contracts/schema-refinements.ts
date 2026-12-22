import {createHash} from 'node:crypto';
import {type z} from '@sprout/sdk/package';

type HashIdentityLike = Readonly<{
    canonicalization: string;
    digest: string;
    valueType: string;
    normalization: string;
    effectiveSchemaId: string | null;
}>;

export function sameHashIdentity(
    left: HashIdentityLike,
    right: HashIdentityLike,
): boolean {
    return left.canonicalization === right.canonicalization
        && left.digest === right.digest
        && left.valueType === right.valueType
        && left.normalization === right.normalization
        && left.effectiveSchemaId === right.effectiveSchemaId;
}

export function assertUnique(
    values: readonly string[],
    context: z.RefinementCtx,
    path: Array<string | number>,
): void {
    const seen = new Set<string>();
    for (let index = 0; index < values.length; index += 1) {
        const value = values[index];
        if (seen.has(value)) {
            context.addIssue({
                code: 'custom',
                message: `duplicate value "${value}"`,
                path: [...path, index],
            });
        }
        seen.add(value);
    }
}

export function assertValidUnicode(
    value: string,
    context: z.RefinementCtx,
): void {
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) {
                context.addIssue({
                    code: 'custom',
                    message: 'contains an unpaired high surrogate',
                });
                return;
            }
            index += 1;
        } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            context.addIssue({
                code: 'custom',
                message: 'contains an unpaired low surrogate',
            });
            return;
        }
    }
}

export function normalizedText(value: string): string {
    return value.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

export function stableIdentity(value: unknown): string {
    return JSON.stringify(value);
}

export function sameJson(left: unknown, right: unknown): boolean {
    return stableIdentity(left) === stableIdentity(right);
}

export function semanticItemKey(value: unknown): string {
    if (typeof value === 'string') return normalizedText(value);
    return stableIdentity(value);
}

export function sha256Utf8Digest(value: string): string {
    return `sha256:${createHash('sha256')
        .update(value, 'utf8')
        .digest('hex')}`;
}
