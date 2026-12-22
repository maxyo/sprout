import {parse} from 'libpg-query';
import {z, type SproutToolContext} from '@sprout/sdk/package';
import {DatabaseIntegrationConfigSchema, DatabaseQueryInputSchema} from '../contracts';

const AstSchema = z.object({stmts: z.array(z.object({stmt: z.record(z.string(), z.json())}))});
type Json = z.infer<ReturnType<typeof z.json>>;
type AstObject = Record<string, Json>;

const READ_ONLY_FUNCTIONS = new Set([
    'count', 'min', 'max', 'sum', 'avg', 'bool_and', 'bool_or', 'every',
    'array_agg', 'string_agg', 'json_agg', 'jsonb_agg', 'json_object_agg', 'jsonb_object_agg',
    'abs', 'ceil', 'ceiling', 'floor', 'round', 'trunc', 'mod', 'power', 'sqrt',
    'lower', 'upper', 'length', 'char_length', 'character_length', 'octet_length',
    'concat', 'concat_ws', 'substring', 'substr', 'left', 'right', 'btrim', 'ltrim', 'rtrim',
    'replace', 'split_part', 'strpos', 'regexp_match', 'regexp_matches', 'regexp_replace',
    'now', 'statement_timestamp', 'transaction_timestamp', 'clock_timestamp',
    'date_part', 'date_trunc', 'age', 'to_char', 'to_date', 'to_timestamp',
    'current_database', 'current_schema', 'current_schemas', 'current_setting', 'version',
    'array_length', 'cardinality', 'unnest', 'generate_series',
    'json_build_object', 'jsonb_build_object', 'json_build_array', 'jsonb_build_array',
    'to_json', 'to_jsonb', 'row_to_json', 'json_array_length', 'jsonb_array_length',
    'json_array_elements', 'jsonb_array_elements', 'json_array_elements_text', 'jsonb_array_elements_text',
    'json_each', 'jsonb_each', 'json_each_text', 'jsonb_each_text',
    'row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile',
    'lag', 'lead', 'first_value', 'last_value', 'nth_value',
]);

export async function resolveDatabaseQueryApproval(
    rawInput: unknown,
    context: SproutToolContext,
): Promise<'none' | 'normal' | 'critical'> {
    if (context.integration?.provider !== 'database') {
        throw new TypeError('Database approval requires the admitted database connection.');
    }
    const config = DatabaseIntegrationConfigSchema.parse(context.integration.config);
    const input = DatabaseQueryInputSchema.parse(rawInput);
    if (config.approvesMode === 'critical') return 'critical';
    return config.driver === 'postgres' && await isReadOnlyPostgresQuery(input.sql) ? 'none' : 'normal';
}

export async function isReadOnlyPostgresQuery(sql: string): Promise<boolean> {
    try {
        const ast = AstSchema.parse(await parse(sql));
        if (ast.stmts.length !== 1) return false;
        const statement = ast.stmts[0]?.stmt;
        if (statement === undefined || Object.keys(statement).length !== 1) return false;
        if (statement.VariableShowStmt !== undefined) return true;
        if (statement.ExplainStmt !== undefined) {
            const explain = object(statement.ExplainStmt);
            if (explain === null) return false;
            const options = explain.options ?? [];
            if (!Array.isArray(options)) return false;
            const analyze = options.map(option => object(object(option)?.DefElem)?.defname === 'analyze'
                ? object(object(option)?.DefElem) : null).filter(option => option !== null);
            if (analyze.length > 1) return false;
            const argument = object(analyze[0]?.arg);
            const value = object(argument?.String)?.sval;
            const executes = analyze.length === 1
                && !(typeof value === 'string' && ['false', 'off', '0'].includes(value.toLowerCase()));
            return !executes || isReadOnlySelect(explain.query);
        }
        return isReadOnlySelect(statement);
    } catch {
        return false;
    }
}

function isReadOnlySelect(value: Json | undefined): boolean {
    if (value === undefined || object(value)?.SelectStmt === undefined) return false;
    const pending: Json[] = [value];
    while (pending.length > 0) {
        const current = pending.pop();
        if (Array.isArray(current)) {
            pending.push(...current);
            continue;
        }
        const node = object(current);
        if (node === null) continue;
        for (const [key, child] of Object.entries(node)) {
            if (key.endsWith('Stmt') && key !== 'SelectStmt') return false;
            if (key === 'intoClause' && child !== null) return false;
            if (key === 'lockingClause' && Array.isArray(child) && child.length > 0) return false;
            if (key === 'FuncCall') {
                const names = object(child)?.funcname;
                if (!Array.isArray(names)) return false;
                const parts = names.map(part => object(object(part)?.String)?.sval);
                if (parts.length !== 1 && !(parts.length === 2 && parts[0] === 'pg_catalog')) return false;
                const name = parts.at(-1);
                if (typeof name !== 'string' || !READ_ONLY_FUNCTIONS.has(name)) return false;
            }
            pending.push(child);
        }
    }
    return true;
}

function object(value: Json | undefined): AstObject | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
}
