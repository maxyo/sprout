import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import {
    AgentConfigSchema,
    HostAgentNameSchema,
    type AgentConfig,
} from '../schemas/agent-config.schema';

const PROMPT_EXTENSION = '.md';
const SPEC_EXTENSION = '.yaml';

export function loadBuiltInAgents(dir: string): AgentConfig[] {
    return loadAgentDirectory(dir);
}

export function loadPackageAgents(
    packageRoot: string,
    directory: string,
    packageName: string,
): AgentConfig[] {
    const resolvedRoot = fs.realpathSync(packageRoot);
    const resolvedDirectory = fs.realpathSync(path.resolve(resolvedRoot, directory));
    const relative = path.relative(resolvedRoot, resolvedDirectory);
    if (
        relative === ''
        || relative === '..'
        || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)
    ) {
        throw new Error(
            `Package "${packageName}" agent directory must be inside its package root.`,
        );
    }
    return loadAgentDirectory(resolvedDirectory, packageName);
}

function loadAgentDirectory(dir: string, packageName?: string): AgentConfig[] {
    if (!fs.existsSync(dir)) {
        throw new Error(`Agent directory not found: ${dir}`);
    }
    const entries = fs.readdirSync(dir);
    const yamlFiles = entries
        .filter((f) => f.endsWith(SPEC_EXTENSION))
        .sort();
    const agents: AgentConfig[] = [];
    for (const file of yamlFiles) {
        const filePath = path.join(dir, file);
        const raw = yaml.load(fs.readFileSync(filePath, 'utf8'));
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`Built-in agent ${file}: YAML must contain a top-level object`);
        }
        const spec = raw as Record<string, unknown>;
        if (!hasInlineTask(spec)) {
            const baseName = file.slice(0, -SPEC_EXTENSION.length);
            const mdPath = path.join(dir, `${baseName}${PROMPT_EXTENSION}`);
            if (!fs.existsSync(mdPath)) {
                throw new Error(`Built-in agent ${file}: missing prompt ${baseName}${PROMPT_EXTENSION} and no inline identity.task`);
            }
            const taskText = fs.readFileSync(mdPath, 'utf8');
            const identity = (spec.identity as Record<string, unknown> | undefined) ?? {};
            spec.identity = {...identity, task: taskText};
        }
        const parsed = AgentConfigSchema.safeParse(spec);
        if (!parsed.success) {
            throw new Error(`Agent ${file}: ${formatZodIssues(parsed.error.issues)}`);
        }
        if (packageName !== undefined && !parsed.data.name.startsWith(`${packageName}/`)) {
            throw new Error(
                `Package "${packageName}" agent ${file} must use a name prefixed with `
                + `"${packageName}/".`,
            );
        }
        if (packageName === undefined && !HostAgentNameSchema.safeParse(parsed.data.name).success) {
            throw new Error(
                `Host agent ${file} must use an unqualified kebab-case name.`,
            );
        }
        agents.push(parsed.data);
    }
    return agents;
}

function hasInlineTask(spec: Record<string, unknown>): boolean {
    const identity = spec.identity;
    if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) return false;
    const task = (identity as Record<string, unknown>).task;
    return typeof task === 'string' && task.length > 0;
}

function formatZodIssues(issues: ReadonlyArray<{path: ReadonlyArray<PropertyKey>; message: string}>): string {
    return issues
        .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
        .join('; ');
}
