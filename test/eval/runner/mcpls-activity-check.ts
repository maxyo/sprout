import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import type {EvalAgentMcpCall} from '../helpers/eval-client';
import type {EvalCheck} from './case-schema';
import type {CheckContext, CheckResult} from './checks';

type McplsCheck = Extract<EvalCheck, {kind: 'dynamic_mcpls_activity'}>;
type Target = NonNullable<McplsCheck['target']>;

const PositionSchema = z.object({line: z.number().int().nonnegative(), character: z.number().int().nonnegative()});
const RangeSchema = z.object({start: PositionSchema, end: PositionSchema});
const LocationSchema = z.object({uri: z.string().min(1), range: RangeSchema});
const SymbolSchema = z.object({name: z.string().trim().min(1), kind: z.union([z.string().min(1), z.number().int()]), range: RangeSchema});
const DocumentSymbolsSchema = z.object({symbols: z.array(SymbolSchema).min(1)});
const WorkspaceSymbolsSchema = z.object({symbols: z.array(z.object({
    name: z.string().trim().min(1), location: LocationSchema,
})).min(1)});
const LocationsSchema = z.union([z.object({locations: z.array(LocationSchema).min(1)}), z.array(LocationSchema).min(1)]);
const HoverSchema = z.object({contents: z.string().trim().min(1)});
const DiagnosticsSchema = z.object({diagnostics: z.array(z.object({
    message: z.string().trim().min(1), range: RangeSchema,
}))});
const HierarchyItemSchema = z.object({name: z.string().trim().min(1), uri: z.string().min(1), range: RangeSchema});
const InputSchema = z.object({
    file_path: z.string().min(1).optional(),
    item: z.object({uri: z.string().min(1)}).passthrough().optional(),
    query: z.string().max(1000).optional(),
}).passthrough();
const TextBlockSchema = z.object({type: z.literal('text'), text: z.string()});

export function checkDynamicMcplsActivity(
    check: McplsCheck,
    ctx: Pick<CheckContext, 'output' | 'agentMcpCalls' | 'agentMcpCallsTruncated'>,
): CheckResult {
    const repository = z.object({repository: z.string()}).safeParse(ctx.output);
    if (check.target !== undefined && (!repository.success || repository.data.repository !== check.target.repository)) {
        return {kind: check.kind, ok: false, detail: `terminal output does not identify target repository ${check.target.repository}`};
    }
    const operations = [...new Set(ctx.agentMcpCalls.filter((call) =>
        call.server === 'mcpls' && call.status === 'success' && meaningfulCall(call, check.target)
    ).map(({operation}) => operation))].sort();
    const ok = !ctx.agentMcpCallsTruncated && operations.length >= check.minDistinctOperations;
    return {
        kind: check.kind,
        ok,
        detail: ok ? null : `successful non-empty safe mcpls operations=${operations.length} `
            + `[${operations.join(', ')}], expected at least ${check.minDistinctOperations}; `
            + 'results must be complete, valid operation results on the target files'
            + (ctx.agentMcpCallsTruncated ? '; captured action events were truncated' : ''),
    };
}

function meaningfulCall(call: EvalAgentMcpCall, target: Target | undefined): boolean {
    const input = InputSchema.safeParse(decodePayload(call.input));
    if (!input.success) return false;
    const output = decodePayload(call.output);
    const file = input.data.file_path ?? input.data.item?.uri;
    if (call.operation !== 'workspace_symbol_search' && (
        file === undefined || (target !== undefined && !isTargetFile(file, target))
    )) return false;
    switch (call.operation) {
        case 'get_document_symbols': return DocumentSymbolsSchema.safeParse(output).success;
        case 'workspace_symbol_search': {
            const parsed = WorkspaceSymbolsSchema.safeParse(output);
            return input.data.query !== undefined && parsed.success
                && (target === undefined || parsed.data.symbols.some((symbol) => isTargetFile(symbol.location.uri, target)));
        }
        case 'get_definition':
        case 'get_references':
        case 'go_to_implementation':
        case 'go_to_type_definition': return LocationsSchema.safeParse(output).success;
        case 'get_hover': {
            const parsed = HoverSchema.safeParse(output);
            return parsed.success && !/^no hover information available\.?$/iu.test(parsed.data.contents);
        }
        case 'get_diagnostics':
        case 'get_cached_diagnostics': return DiagnosticsSchema.safeParse(output).success;
        case 'prepare_call_hierarchy': return z.object({items: z.array(HierarchyItemSchema).min(1)}).safeParse(output).success;
        case 'get_incoming_calls': return z.object({calls: z.array(z.object({from: HierarchyItemSchema})).min(1)}).safeParse(output).success;
        case 'get_outgoing_calls': return z.object({calls: z.array(z.object({to: HierarchyItemSchema})).min(1)}).safeParse(output).success;
        default: return false;
    }
}

function decodePayload(value: unknown, depth = 0): unknown {
    if (depth > 6) return null;
    if (typeof value === 'string') {
        try { return decodePayload(JSON.parse(value) as unknown, depth + 1); }
        catch { return null; }
    }
    if (typeof value !== 'object' || value === null) return null;
    if (Array.isArray(value)) {
        const block = value.length === 1 ? TextBlockSchema.safeParse(value[0]) : null;
        return block?.success ? decodePayload(block.data.text, depth + 1) : value;
    }
    const record = value as Record<string, unknown>;
    if (record.omitted === true || record.truncated === true || record.unserializable === true
        || record.isError === true || record.is_error === true || record.status === 'error'
        || record.status === 'failed' || (record.error !== undefined && record.error !== null)) return null;
    if (Array.isArray(record.content)) {
        if (record.content.length !== 1) return null;
        const block = TextBlockSchema.safeParse(record.content[0]);
        return block.success ? decodePayload(block.data.text, depth + 1) : null;
    }
    if (record.structuredContent !== undefined) return decodePayload(record.structuredContent, depth + 1);
    return record;
}

function isTargetFile(value: string, target: Target): boolean {
    let file = value;
    if (file.startsWith('file:')) {
        try { file = fileURLToPath(file); } catch { return false; }
    }
    if (file.includes('\\') || file.includes('\0')) return false;
    const relative = path.posix.relative(target.workspaceRoot, path.posix.resolve(target.workspaceRoot, file));
    return target.files.includes(relative);
}
