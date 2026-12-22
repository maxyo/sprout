import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {load} from 'js-yaml';
import {z} from 'zod';

const execute = promisify(execFile);
const TaskSchema = z.object({name: z.string(), 'ansible.builtin.command': z.union([z.string(), z.object({argv: z.union([z.string(), z.array(z.string())])})]).optional()});
const RoleSchema = z.array(z.object({name: z.string(), block: z.array(TaskSchema).optional()}));
const CheckResultSchema = z.object({results: z.array(z.string()), before: z.array(z.string()), after: z.array(z.string()), unchanged: z.boolean()});

void test('cold backup integrity and graph checks never create WAL sidecars or alter the backup', async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'sprout-cold-backup-'));
    t.after(async () => {await rm(directory, {recursive: true, force: true});});
    const role = RoleSchema.parse(load(await readFile('deploy/ansible/roles/sprout/tasks/main.yml', 'utf8')));
    const deployment = role.find(task => task.name === 'Deploy release')?.block;
    assert.ok(deployment);
    const checks = ['Verify cold database backup', 'Verify cold memory database backup', 'Verify memory backup carries a usable graph']
        .map(name => {
            const task = deployment.find(candidate => candidate.name === name);
            assert.ok(task?.['ansible.builtin.command'], name);
            const command = task['ansible.builtin.command'];
            assert.notEqual(typeof command, 'string', 'Backup verification must pass an argv array');
            assert.ok(typeof command === 'object');
            assert.ok(Array.isArray(command.argv), 'Backup verification must retain a literal argv array');
            return command.argv;
        });
    const {stdout} = await execute('python3', ['-c', `
import hashlib, json, pathlib, sqlite3, sys, urllib.parse
checks=json.loads(sys.argv[1])
root=pathlib.Path(sys.argv[2])/'cold backup ?mode=rw#%20&x=1'
backup=root/'backups'/'test-release'
backup.mkdir(parents=True)
for name in ('tasks.sqlite','memory.sqlite'):
    database=sqlite3.connect(str(root/name))
    assert database.execute('PRAGMA journal_mode=WAL').fetchone()[0]=='wal'
    database.execute('CREATE TABLE typegraph_nodes (id TEXT PRIMARY KEY, deleted_at TEXT)')
    database.execute("INSERT INTO typegraph_nodes VALUES ('retained',NULL)")
    database.commit()
    destination=sqlite3.connect(str(backup/name))
    database.backup(destination)
    destination.close()
    database.close()
    assert (backup/name).read_bytes()[18:20]==b'\\x02\\x02', 'Fixture must retain the WAL header'
before=sorted(p.name for p in backup.iterdir())
digests={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in backup.iterdir()}
results=[]
for argv in checks:
    assert len(argv)==4 and argv[:2]==['sqlite3','-readonly']
    template=argv[2]
    if template.startswith('file:'):
        name='memory.sqlite' if '/memory.sqlite' in template else 'tasks.sqlite'
        expected='file:{{ (sprout_data_dir ~ \\'/backups/\\' ~ sprout_release_id ~ \\'/'+name+'\\') | urlencode }}?mode=ro&immutable=1'
        assert template==expected, 'Unexpected immutable URI template'
        uri='file:'+urllib.parse.quote(str(backup/name),safe='/')+'?mode=ro&immutable=1'
    else:
        resolved=template.replace('{{ sprout_data_dir }}',str(root)).replace('{{ sprout_release_id }}','test-release')
        uri='file:'+urllib.parse.quote(resolved,safe='/')+'?mode=ro'
    database=sqlite3.connect(uri,uri=True)
    results.append(str(database.execute(argv[3]).fetchone()[0]))
    database.close()
after=sorted(p.name for p in backup.iterdir())
unchanged=all(hashlib.sha256((backup/name).read_bytes()).hexdigest()==digest for name,digest in digests.items())
print(json.dumps({'results':results,'before':before,'after':after,'unchanged':unchanged}))
`, JSON.stringify(checks), directory], {timeout: 10_000, maxBuffer: 16_384});
    const result = CheckResultSchema.parse(JSON.parse(stdout) as unknown);
    assert.deepEqual(result.results, ['ok', 'ok', '1']);
    assert.deepEqual(result.before, ['memory.sqlite', 'tasks.sqlite']);
    assert.equal(result.unchanged, true);
    assert.deepEqual(result.after, result.before, 'Verifying a cold backup must not leave -wal or -shm files');
});
