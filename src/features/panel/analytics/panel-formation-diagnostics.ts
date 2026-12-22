import type {DataSource} from 'typeorm';
import {z} from 'zod';
import {MemoryFormationValidationIssuesSchema} from '../../memory/formation/memory-formation-validation-issue';

export const PanelFormationDiagnosticSchema = z.object({
    jobId: z.string().min(1).max(256),
    jobStatus: z.enum(['queued', 'deferred', 'running', 'completed', 'failed']),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    receipt: z.object({
        entryCount: z.number().int().nonnegative(),
        invalidatedCount: z.number().int().nonnegative(),
        blockedCount: z.number().int().nonnegative(),
    }).nullable(),
    validationIssues: MemoryFormationValidationIssuesSchema.nullable(),
});

type Diagnostic = z.infer<typeof PanelFormationDiagnosticSchema>;

export async function readPanelFormationDiagnostics(
    dataSource: DataSource,
    sourceIds: readonly string[],
): Promise<ReadonlyMap<string, Diagnostic>> {
    const selected = [...new Set(sourceIds)].slice(0, 200);
    if (selected.length === 0) return new Map();
    const jobIds = [...new Set(selected.map((id) => id.split(':')[0]))];
    const rows = await dataSource.query<unknown[]>(`
        SELECT job.id AS jobId, job.status AS jobStatus, job.publishedEntryCount,
            job.id || ':' || json_extract(phase.value, '$.attempt') || ':' ||
                json_extract(phase.value, '$.leaseEpoch') || ':' || json_extract(phase.value, '$.phase') AS sourceId,
            substr(json_extract(phase.value, '$.validationIssues'), 1, 2048) AS issuesJson,
            CASE WHEN json_valid(job.publicationReceiptJson) THEN json_object(
                'entryCount', json_extract(job.publicationReceiptJson, '$.entryCount'),
                'invalidatedCount', json_extract(job.publicationReceiptJson, '$.invalidatedCount'),
                'blockedCount', json_extract(job.publicationReceiptJson, '$.blockedCount')) END AS receiptJson
        FROM memory_formation_jobs job
        JOIN json_each(CASE WHEN json_valid(job.phaseTelemetryJson) THEN job.phaseTelemetryJson ELSE '{}' END, '$.phases') phase
        WHERE job.id IN (${jobIds.map(() => '?').join(',')}) LIMIT 2000`, jobIds);
    const result = new Map<string, Diagnostic>();
    const selectedSet = new Set(selected);
    const rowSchema = z.object({sourceId: z.string(), issuesJson: z.string().nullable(), receiptJson: z.string().nullable()});
    for (const raw of rows) {
        const row = rowSchema.safeParse(raw);
        if (!row.success || !selectedSet.has(row.data.sourceId)) continue;
        const fields = z.record(z.string(), z.unknown()).parse(raw);
        const issues = MemoryFormationValidationIssuesSchema.safeParse(parseJson(row.data.issuesJson));
        const receipt = PanelFormationDiagnosticSchema.shape.receipt.safeParse(parseJson(row.data.receiptJson));
        const diagnostic = PanelFormationDiagnosticSchema.safeParse({...fields,
            validationIssues: issues.success ? issues.data : null,
            receipt: receipt.success ? receipt.data : null});
        if (diagnostic.success) result.set(row.data.sourceId, diagnostic.data);
    }
    return result;
}

function parseJson(value: string | null): unknown {
    if (value === null) return null;
    try { return JSON.parse(value) as unknown; }
    catch { return null; }
}
