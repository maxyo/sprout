import {StorageProjectCheckSchema, StorageProjectCheckResultSchema} from '@sprout/sdk';
import {defineContract, z} from '@sprout/sdk/package';

export const SkipLocalChecksSchema = z.array(z.object({
    check: StorageProjectCheckSchema,
    reason: z.string().trim().min(1).max(2_000)
        .describe('Why this local check is unnecessary or unavailable, and which CI job or suitable environment will verify it.'),
}).strict()).max(4).refine(items => new Set(items.map(item => item.check)).size === items.length,
    'Each local check may be skipped only once.')
    .describe('Explicit local execution skips. Never bypass required test implementation, independent review or final-head CI.');

export const ScmLocalCheckReportSchema = defineContract('sprout://contracts/scm-local-check-report', z.object({
    schemaVersion: z.literal(1),
    results: z.array(z.union([StorageProjectCheckResultSchema, z.object({
        check: StorageProjectCheckSchema,
        status: z.literal('skipped'),
        exitCode: z.null(),
        durationMs: z.literal(0),
        outputTail: z.string().trim().min(1).max(2_000),
        outputTruncated: z.literal(false),
    }).strict()])).min(1).max(4),
}).strict());
