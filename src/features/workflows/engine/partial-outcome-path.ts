import {z} from 'zod';

const MAX_PATH_SEGMENTS = 32;
const MAX_WILDCARDS = 8;
const PATH_SEGMENT = /^[A-Za-z0-9_-]{1,128}(?:\[\*\])?$/u;

export type WorkflowPartialOutcomePathSegment = {
    readonly property: string;
    readonly wildcard: boolean;
};

export const WorkflowPartialOutcomeJsonPathSchema = z.string()
    .min(3)
    .max(512)
    .superRefine((path, context) => {
        try {
            parseWorkflowPartialOutcomeJsonPath(path);
        } catch (error) {
            context.addIssue({
                code: 'custom',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    });

export function parseWorkflowPartialOutcomeJsonPath(
    path: string,
): readonly WorkflowPartialOutcomePathSegment[] {
    if (!path.startsWith('$.')) {
        throw new Error('must start with "$."');
    }
    const rawSegments = path.slice(2).split('.');
    if (
        rawSegments.length === 0
        || rawSegments.length > MAX_PATH_SEGMENTS
        || rawSegments.some((segment) => !PATH_SEGMENT.test(segment))
    ) {
        throw new Error(
            `must contain 1-${MAX_PATH_SEGMENTS} bounded dot-property segments `
            + 'with optional [*] projection',
        );
    }
    const segments = rawSegments.map((segment) => {
        const wildcard = segment.endsWith('[*]');
        return {
            property: wildcard ? segment.slice(0, -3) : segment,
            wildcard,
        };
    });
    if (segments.filter(({wildcard}) => wildcard).length > MAX_WILDCARDS) {
        throw new Error(`must contain at most ${MAX_WILDCARDS} wildcard projections`);
    }
    return segments;
}
