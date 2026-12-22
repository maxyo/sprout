import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {buildPanelOpenApi} from './panel-openapi.cli';

function snapshot(directory: string): Map<string, string> {
    const files = new Map<string, string>();
    if (!existsSync(directory)) return files;
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) for (const [name, content] of snapshot(path)) files.set(name, content);
        else files.set(path, readFileSync(path, 'utf8'));
    }
    return files;
}

async function generate(): Promise<void> {
    const root = resolve(__dirname, '../../..');
    const web = join(root, 'web');
    const destination = join(root, 'docs/api/panel.openapi.json');
    const previousSpec = existsSync(destination) ? readFileSync(destination, 'utf8') : '';
    const generatedDirectory = join(web, 'src/api/generated');
    const previous = snapshot(generatedDirectory);
    const nextSpec = `${JSON.stringify(await buildPanelOpenApi(), null, 2)}\n`;
    mkdirSync(join(root, 'docs/api'), {recursive: true});
    writeFileSync(destination, nextSpec);
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['exec', '--', 'orval', '--config', 'orval.config.ts'], {cwd: web, stdio: 'inherit'});
    if (process.argv.includes('--check')) {
        const next = snapshot(generatedDirectory);
        const changed = new Set([...previous.keys(), ...next.keys()].filter(path => previous.get(path) !== next.get(path)));
        if (previousSpec !== nextSpec) changed.add(destination);
        if (changed.size) throw new Error(`Panel API generation was stale (${changed.size} files). Run npm run panel:client:generate and include the generated files.`);
    }
}
void generate().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
});
