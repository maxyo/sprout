import {z} from 'zod';
import {SemverVersionPattern, VersionStringSchema} from './version';

const ComparatorPattern = `(?:\\^|~|>=|<=|>|<|=)?${SemverVersionPattern}`;
const ComparatorClausePattern = `(?:\\*|${ComparatorPattern})(?:\\s+${ComparatorPattern})*`;

export const VersionRangeSchema = z
    .string()
    .trim()
    .min(1)
    .regex(new RegExp(`^${ComparatorClausePattern}(?:\\s*\\|\\|\\s*${ComparatorClausePattern})*$`, 'u'));

export type VersionRange = z.infer<typeof VersionRangeSchema>;

type ParsedVersion = {
    major: number;
    minor: number;
    patch: number;
    prerelease: string[];
};

type ComparatorOperator = '>=' | '>' | '<=' | '<' | '=';

type Comparator = {
    operator: ComparatorOperator;
    version: ParsedVersion;
};

const COMPARATOR_PREFIXES = ['>=', '<=', '>', '<', '='] as const;

export function satisfiesVersionRange(version: string, range: string): boolean {
    const parsedVersion = parseVersion(version);
    const parsedRange = VersionRangeSchema.safeParse(range);
    if (!parsedVersion || !parsedRange.success) return false;

    return parsedRange.data
        .split('||')
        .map((clause) => clause.trim())
        .some((clause) => satisfiesComparatorClause(parsedVersion, clause));
}

function satisfiesComparatorClause(version: ParsedVersion, clause: string): boolean {
    if (clause === '*') return version.prerelease.length === 0;

    const comparators = clause
        .split(/\s+/u)
        .filter((token) => token.length > 0)
        .flatMap(expandComparatorToken);

    if (version.prerelease.length > 0 && !hasMatchingPrereleaseComparator(version, comparators)) return false;

    return comparators.every((comparator) => compareWithComparator(version, comparator));
}

function expandComparatorToken(token: string): Comparator[] {
    if (token.startsWith('^')) {
        const version = parseVersion(token.slice(1));
        if (!version) return [];

        return [
            {operator: '>=', version},
            {operator: '<', version: nextCaretUpperBound(version)},
        ];
    }

    if (token.startsWith('~')) {
        const version = parseVersion(token.slice(1));
        if (!version) return [];

        return [
            {operator: '>=', version},
            {operator: '<', version: {major: version.major, minor: version.minor + 1, patch: 0, prerelease: []}},
        ];
    }

    const operator = parseComparatorOperator(token);
    const rawVersion = operator ? token.slice(operator.length) : token;
    const version = parseVersion(rawVersion);
    if (!version) return [];

    return [{operator: operator ?? '=', version}];
}

function parseComparatorOperator(token: string): ComparatorOperator | null {
    return COMPARATOR_PREFIXES.find((prefix) => token.startsWith(prefix)) ?? null;
}

function nextCaretUpperBound(version: ParsedVersion): ParsedVersion {
    if (version.major > 0) {
        return {major: version.major + 1, minor: 0, patch: 0, prerelease: []};
    }

    if (version.minor > 0) {
        return {major: 0, minor: version.minor + 1, patch: 0, prerelease: []};
    }

    return {major: 0, minor: 0, patch: version.patch + 1, prerelease: []};
}

function compareWithComparator(version: ParsedVersion, comparator: Comparator): boolean {
    const compared = compareVersions(version, comparator.version);

    switch (comparator.operator) {
        case '>=':
            return compared >= 0;
        case '>':
            return compared > 0;
        case '<=':
            return compared <= 0;
        case '<':
            return compared < 0;
        case '=':
            return compared === 0;
    }
}

function hasMatchingPrereleaseComparator(version: ParsedVersion, comparators: readonly Comparator[]): boolean {
    return comparators.some((comparator) => (
        comparator.version.major === version.major
        && comparator.version.minor === version.minor
        && comparator.version.patch === version.patch
        && comparator.version.prerelease.length > 0
    ));
}

function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
    if (left.major !== right.major) return left.major - right.major;
    if (left.minor !== right.minor) return left.minor - right.minor;
    if (left.patch !== right.patch) return left.patch - right.patch;
    return comparePrereleaseIdentifiers(left.prerelease, right.prerelease);
}

function comparePrereleaseIdentifiers(left: readonly string[], right: readonly string[]): number {
    if (left.length === 0 && right.length === 0) return 0;
    if (left.length === 0) return 1;
    if (right.length === 0) return -1;

    const maxLength = Math.max(left.length, right.length);
    for (let index = 0; index < maxLength; index += 1) {
        const leftIdentifier = left[index];
        const rightIdentifier = right[index];

        if (leftIdentifier === undefined) return -1;
        if (rightIdentifier === undefined) return 1;
        if (leftIdentifier === rightIdentifier) continue;

        const compared = comparePrereleaseIdentifier(leftIdentifier, rightIdentifier);
        if (compared !== 0) return compared;
    }

    return 0;
}

function comparePrereleaseIdentifier(left: string, right: string): number {
    const leftNumeric = /^\d+$/u.test(left);
    const rightNumeric = /^\d+$/u.test(right);

    if (leftNumeric && rightNumeric) return compareNumericIdentifier(left, right);
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function compareNumericIdentifier(left: string, right: string): number {
    const normalizedLeft = left.replace(/^0+/u, '') || '0';
    const normalizedRight = right.replace(/^0+/u, '') || '0';

    if (normalizedLeft.length !== normalizedRight.length) return normalizedLeft.length - normalizedRight.length;
    if (normalizedLeft < normalizedRight) return -1;
    if (normalizedLeft > normalizedRight) return 1;
    return 0;
}

function parseVersion(version: string): ParsedVersion | null {
    const parsed = VersionStringSchema.safeParse(version);
    if (!parsed.success) return null;

    const [withoutBuild] = parsed.data.split('+', 1);
    const prereleaseSeparatorIndex = withoutBuild.indexOf('-');
    const core = prereleaseSeparatorIndex === -1 ? withoutBuild : withoutBuild.slice(0, prereleaseSeparatorIndex);
    const prerelease = prereleaseSeparatorIndex === -1 ? undefined : withoutBuild.slice(prereleaseSeparatorIndex + 1);
    const [major, minor, patch] = core.split('.');

    return {
        major: Number.parseInt(major, 10),
        minor: Number.parseInt(minor, 10),
        patch: Number.parseInt(patch, 10),
        prerelease: prerelease?.split('.') ?? [],
    };
}
