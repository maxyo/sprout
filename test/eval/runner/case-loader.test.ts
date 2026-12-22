import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    expandMatrix,
    loadCases,
    loadProjectEvalCases,
    readFilters,
    type EvalFilters,
} from './case-loader';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

const NO_FILTERS: EvalFilters = {
    cases: null,
    agents: null,
    providers: null,
    suites: null,
    includePending: false,
};
const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const PROCESSING_SERVICE_LSP_PROMPT = 'проверь на проекте https://gitlab.example.com/acme/external/processing-service есть ли там LSP у агента. Нужно счекаутится на проект и агента там попросить подергать лсп';

const AGENT_CASE = `
id: fetch-widget
description: d
matrix: {agents: [eval-cli, eval-api], providers: [codex, claude]}
steps:
  - prompt: p
    checks:
      - {kind: envelope_success}
`;

function workflowCase(
    id: string,
    extra = '',
): string {
    return `
id: ${id}
description: ${id}
type: workflow
suites: [workflow-smoke]
matrix: {providers: [codex, claude]}
workflow: self
${extra}
checks:
  - {kind: envelope_success}
  - {kind: output_field_equals, field: value, value: ok}
`;
}

function workflowYaml(name: string): string {
    return `
dslVersion: 3
name: ${name}
inputSchema:
  type: object
  additionalProperties: true
outputSchema: &output
  type: object
  properties:
    value: {type: string}
  required: [value]
  additionalProperties: false
steps:
  - id: produce
    value: {value: ok}
    outputSchema: *output
returns: \${steps.produce.output}
`;
}

type ProjectFixture = {
    readonly root: string;
    readonly centralCasesDir: string;
    readonly catalogRoot: string;
};

function createProjectFixture(): ProjectFixture {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-project-'));
    const centralCasesDir = path.join(root, 'test', 'eval', 'cases');
    const catalogRoot = path.join(root, 'packages');
    fs.mkdirSync(centralCasesDir, {recursive: true});
    fs.mkdirSync(catalogRoot, {recursive: true});
    return {root, centralCasesDir, catalogRoot};
}

function writeFile(root: string, relativePath: string, content: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
}

function writePackage(input: {
    readonly fixture: ProjectFixture;
    readonly directory: string;
    readonly packageName: string;
    readonly workflows: Readonly<Record<string, Readonly<Record<string, string>>>>;
    readonly contributionExpression?: string;
}): string {
    const packageRoot = path.join(input.fixture.catalogRoot, input.directory);
    writeSproutPackageFixture({
        packageRoot,
        name: input.packageName,
        workflowsDirectory: 'workflows',
        contributionExpression: input.contributionExpression,
    });
    for (const [workflowName, evalFiles] of Object.entries(input.workflows)) {
        const workflowRoot = path.join('workflows', workflowName);
        writeFile(packageRoot, path.join(workflowRoot, 'workflow.yaml'), workflowYaml(workflowName));
        for (const [relativePath, content] of Object.entries(evalFiles)) {
            writeFile(packageRoot, path.join(workflowRoot, 'evals', relativePath), content);
        }
    }
    return packageRoot;
}

function withCasesDir(files: Readonly<Record<string, string>>, run: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-cases-'));
    try {
        for (const [name, content] of Object.entries(files)) {
            writeFile(dir, name, content);
        }
        run(dir);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

function withProject(run: (fixture: ProjectFixture) => void): void {
    const fixture = createProjectFixture();
    try {
        run(fixture);
    } finally {
        fs.rmSync(fixture.root, {recursive: true, force: true});
    }
}

void test('readFilters parses comma-separated env lists', () => {
    assert.deepEqual(readFilters({}), NO_FILTERS);
    assert.deepEqual(
        readFilters({
            EVAL_CASE: 'fetch-widget',
            EVAL_AGENT: 'eval-cli',
            EVAL_PROVIDER: 'codex',
            EVAL_SUITE: 'agent-smoke',
        }),
        {
            cases: ['fetch-widget'],
            agents: ['eval-cli'],
            providers: ['codex'],
            suites: ['agent-smoke'],
            includePending: false,
        },
    );
});

void test('readFilters rejects invalid, empty and duplicate filter lists', () => {
    assert.throws(() => readFilters({EVAL_PROVIDER: 'openai'}), /Invalid EVAL_PROVIDER/u);
    assert.throws(() => readFilters({EVAL_PROVIDER: 'codex,'}), /Invalid EVAL_PROVIDER/u);
    assert.throws(() => readFilters({EVAL_AGENT: 'eval_api'}), /Invalid EVAL_AGENT/u);
    assert.throws(() => readFilters({EVAL_CASE: ' '}), /Invalid EVAL_CASE/u);
    assert.throws(() => readFilters({EVAL_SUITE: 'agent_smoke'}), /Invalid EVAL_SUITE/u);
    assert.throws(
        () => readFilters({EVAL_CASE: 'fetch-widget,fetch-widget'}),
        /duplicate values/u,
    );
});

void test('loadCases keeps flat central direct-agent compatibility', () => {
    const caseWithSuite = AGENT_CASE.replace(
        'description: d',
        'description: d\nsuites: [agent-smoke]',
    );
    withCasesDir({'a.case.yaml': caseWithSuite, 'ignored.yaml': 'x: 1'}, (dir) => {
        const all = loadCases(dir, NO_FILTERS);
        assert.deepEqual(all.map((evalCase) => evalCase.id), ['fetch-widget']);

        const filtered = loadCases(dir, {
            cases: ['fetch-widget'],
            agents: ['eval-api'],
            providers: ['codex'],
            suites: ['agent-smoke'],
            includePending: false,
        });
        assert.equal(filtered[0]?.type, 'agent');
        if (filtered[0]?.type !== 'agent') assert.fail('Expected an agent case.');
        assert.deepEqual(filtered[0].matrix, {agents: ['eval-api'], providers: ['codex']});
    });
});

void test('loadCases keeps dynamic workflow case provenance on expanded cells', () => {
    withCasesDir({
        'dynamic.case.yaml': `
id: dynamic-smoke
description: d
type: dynamic_workflow
matrix: {providers: [codex]}
prompt: Create and run a dynamic workflow.
checks:
  - {kind: envelope_success}
`,
    }, (dir) => {
        const cases = loadCases(dir, NO_FILTERS);
        assert.equal(cases[0]?.type, 'dynamic_workflow');
        const cells = expandMatrix(cases);
        assert.deepEqual(
            cells.map((cell) => `${cell.subject.kind}:${cell.subject.name}/${cell.provider}`),
            ['dynamic_workflow:assistant/codex'],
        );
        assert.match(cells[0]?.subjectProvenanceOverride?.sourcePath ?? '', /dynamic\.case\.yaml$/u);
        assert.match(
            cells[0]?.subjectProvenanceOverride?.configHash ?? '',
            /^sha256:[a-f0-9]{64}$/u,
        );
    });
});

void test('processing-service LSP case preserves the requested prompt byte-for-byte', () => {
    const fileName = 'dynamic-processing-service-lsp.case.yaml';
    const source = fs.readFileSync(
        path.join(REPOSITORY_ROOT, 'test/eval/cases', fileName),
        'utf8',
    );
    withCasesDir({[fileName]: source}, (casesDir) => {
        const cases = loadCases(casesDir, NO_FILTERS);
        assert.equal(cases.length, 1);
        assert.equal(cases[0]?.type, 'dynamic_workflow');
        assert.equal(
            cases[0]?.type === 'dynamic_workflow' ? cases[0].prompt : null,
            PROCESSING_SERVICE_LSP_PROMPT,
        );
    });
});

void test('loadCases rejects central workflow cases and duplicate ids', () => {
    withCasesDir({'workflow.case.yaml': workflowCase('central-workflow')}, (dir) => {
        assert.throws(
            () => loadCases(dir, NO_FILTERS),
            /must be colocated under their owning workflow evals directory/u,
        );
    });
    withCasesDir({'a.case.yaml': AGENT_CASE, 'dup.case.yaml': AGENT_CASE}, (dir) => {
        assert.throws(
            () => loadCases(dir, NO_FILTERS),
            /Duplicate eval case id "fetch-widget".*a\.case\.yaml.*dup\.case\.yaml/u,
        );
    });
});

void test('package evals target a catalog workflow without adding a wrapper workflow', () => {
    withProject((fixture) => {
        writePackage({fixture, directory: 'jira', packageName: '@sprout/jira', workflows: {'jira-develop': {}}});
        const packageRoot = writePackage({fixture, directory: 'acme', packageName: '@sprout/acme', workflows: {'acme-release': {}}});
        const source = workflowCase('acme-mobile-develop', 'inputsFile: ./fixtures/task.json')
            .replace('workflow: self', 'workflow: {name: jira-develop}');
        writeFile(packageRoot, 'evals/acme-mobile-develop.case.yaml', source);
        writeFile(packageRoot, 'evals/fixtures/task.json', '{"issueKey":"ACME-5897"}');
        const cases = loadProjectEvalCases({...fixture, workflowCatalogRoot: fixture.catalogRoot, filters: NO_FILTERS});
        assert.equal(cases.length, 1);
        const current = cases[0];
        assert.equal(current?.type, 'workflow');
        if (current?.type !== 'workflow') throw new Error('expected a workflow eval');
        assert.equal(current.workflow.name, 'jira-develop');
        assert.deepEqual(current.inputs, {issueKey: 'ACME-5897'});
        writeFile(packageRoot, 'evals/acme-mobile-develop.case.yaml', source.replace('jira-develop}', 'missing-flow}'));
        assert.throws(
            () => loadProjectEvalCases({...fixture, workflowCatalogRoot: fixture.catalogRoot, filters: NO_FILTERS}),
            /absent from the validated catalog/u,
        );
        writeFile(packageRoot, 'evals/acme-mobile-develop.case.yaml', source.replace('{name: jira-develop}', 'self'));
        assert.throws(
            () => loadProjectEvalCases({...fixture, workflowCatalogRoot: fixture.catalogRoot, filters: NO_FILTERS}),
            /self has no owner/u,
        );
    });
});

void test('package eval data cannot escape its inventoried eval directory', () => {
    withProject((fixture) => {
        const packageRoot = writePackage({fixture, directory: 'acme', packageName: '@sprout/acme', workflows: {'jira-develop': {}}});
        writeFile(packageRoot, 'outside.json', '{}');
        writeFile(packageRoot, 'evals/mobile.case.yaml', workflowCase('acme-mobile-escape', 'inputsFile: ../outside.json')
            .replace('workflow: self', 'workflow: {name: jira-develop}'));
        assert.throws(
            () => loadProjectEvalCases({...fixture, workflowCatalogRoot: fixture.catalogRoot, filters: NO_FILTERS}),
            /escapes its allowed root/u,
        );
    });
});

void test('loadProjectEvalCases discovers recursive colocated cases deterministically', () => {
    withProject((fixture) => {
        writeFile(fixture.centralCasesDir, 'agent.case.yaml', AGENT_CASE);
        writePackage({
            fixture,
            directory: 'z-package',
            packageName: '@sprout/workflows-z',
            workflows: {
                'z-workflow': {
                    'z/deep.case.yaml': workflowCase('z-deep'),
                    'a.case.yaml': workflowCase('z-first'),
                },
            },
        });
        writePackage({
            fixture,
            directory: 'a-package',
            packageName: '@sprout/workflows-a',
            workflows: {
                'b-workflow': {'b.case.yaml': workflowCase('b-case')},
                'a-workflow': {
                    'nested/z.case.yaml': workflowCase('a-last'),
                    'nested/a.case.yaml': workflowCase(
                        'a-first',
                        'inputsFile: ./fixtures/input.valid.json',
                    ),
                    'nested/fixtures/input.valid.json': '{"source":"fixture","items":[1,true,null]}',
                    'ignored.case.yml': workflowCase('ignored-case'),
                },
            },
        });

        const cases = loadProjectEvalCases({
            centralCasesDir: fixture.centralCasesDir,
            workflowCatalogRoot: fixture.catalogRoot,
            filters: NO_FILTERS,
        });

        assert.deepEqual(cases.map((evalCase) => evalCase.id), [
            'fetch-widget',
            'a-first',
            'a-last',
            'b-case',
            'z-first',
            'z-deep',
        ]);
        const firstWorkflow = cases.find((evalCase) => evalCase.id === 'a-first');
        assert.equal(firstWorkflow?.type, 'workflow');
        if (firstWorkflow?.type !== 'workflow') assert.fail('Expected a workflow case.');
        assert.deepEqual(firstWorkflow.workflow, {name: 'a-workflow'});
        assert.deepEqual(firstWorkflow.inputs, {
            source: 'fixture',
            items: [1, true, null],
        });
    });
});

void test('loadProjectEvalCases does not materialize package schemas during discovery', () => {
    withProject((fixture) => {
        writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            contributionExpression: `{
              tools: [{
                kind: 'tool',
                id: 'eval_unrepresentable',
                description: 'Unrepresentable eval-only schema.',
                effect: 'read',
                idempotent: true,
                surfaces: ['agent', 'workflow'],
                input: z.date(),
                output: z.object({ok: z.boolean()}).strict(),
                handler() {
                  return {ok: true};
                },
              }],
            }`,
            workflows: {
                'classify-task': {
                    'classify.case.yaml': workflowCase('classify-workflow'),
                },
            },
        });

        assert.deepEqual(
            loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }).map((evalCase) => evalCase.id),
            ['classify-workflow'],
        );
    });
});

void test('loadProjectEvalCases enforces workflow self ownership and input containment', () => {
    withProject((fixture) => {
        const packageRoot = writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {
                'classify-task': {
                    'explicit.case.yaml': workflowCase('explicit-owner').replace(
                        'workflow: self',
                        'workflow: {name: another-workflow}',
                    ),
                },
            },
        });
        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }),
            /Invalid eval case file.*explicit\.case\.yaml/u,
        );

        fs.rmSync(path.join(
            packageRoot,
            'workflows',
            'classify-task',
            'evals',
            'explicit.case.yaml',
        ));
        writeFile(
            packageRoot,
            'workflows/classify-task/evals/escape.case.yaml',
            workflowCase('escape-input', 'inputsFile: ../../../outside-input.json'),
        );
        writeFile(packageRoot, 'outside-input.json', '{"escaped":true}');
        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }),
            /inputsFile.*escapes its allowed root/u,
        );
    });
});

void test('loadProjectEvalCases materializes a jira propertiesFile from the case directory', () => {
    const jiraFixture = [
        'jira:',
        '  issues:',
        '    - key: EVAL-1',
        '      summary: Add a retry to the ingest worker',
        '      properties: {sprout.review-state: inline}',
        '      propertiesFile: ./fixtures/properties.json',
    ].join('\n');

    withProject((fixture) => {
        writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {
                'classify-task': {
                    'properties.case.yaml': workflowCase('jira-properties', jiraFixture),
                    'fixtures/properties.json':
                        '{"sprout.technical-plan":{"version":1},"sprout.review-state":"file"}',
                },
            },
        });

        const cases = loadProjectEvalCases({
            centralCasesDir: fixture.centralCasesDir,
            workflowCatalogRoot: fixture.catalogRoot,
            filters: NO_FILTERS,
        });
        const evalCase = cases.find(({id}) => id === 'jira-properties');
        assert.equal(evalCase?.type, 'workflow');
        if (evalCase?.type !== 'workflow') throw new Error('expected a workflow case');
        // The file supplies the bulk; the inline declaration overrides one key.
        assert.deepEqual(evalCase.jira?.issues[0]?.properties, {
            'sprout.technical-plan': {version: 1},
            'sprout.review-state': 'inline',
        });
    });

    withProject((fixture) => {
        writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {
                'classify-task': {
                    'escape.case.yaml': workflowCase(
                        'jira-properties-escape',
                        jiraFixture.replace(
                            './fixtures/properties.json',
                            '../../../outside-properties.json',
                        ),
                    ),
                },
            },
        });
        writeFile(
            path.join(fixture.catalogRoot, 'core'),
            'outside-properties.json',
            '{"escaped":true}',
        );

        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }),
            /propertiesFile.*escapes its allowed root/u,
        );
    });
});

void test('loadProjectEvalCases rejects symlinks escaping a workflow evals directory', () => {
    withProject((fixture) => {
        const packageRoot = writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {'classify-task': {}},
        });
        const outside = writeFile(packageRoot, 'shared/outside.case.yaml', workflowCase('outside'));
        const evalsRoot = path.join(packageRoot, 'workflows', 'classify-task', 'evals');
        fs.mkdirSync(evalsRoot, {recursive: true});
        fs.symlinkSync(outside, path.join(evalsRoot, 'escape.case.yaml'));

        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }),
            /escapes|reachable more than once/u,
        );
    });
});

void test('loadProjectEvalCases pins an inputsFile symlink to its inventoried target', (t) => {
    withProject((fixture) => {
        const packageRoot = writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {
                'classify-task': {
                    'symlink.case.yaml': workflowCase(
                        'symlink-input',
                        'inputsFile: ./fixtures/current.json',
                    ),
                    'fixtures/a.json': '{"target":"a"}',
                    'fixtures/b.json': '{"target":"b"}',
                },
            },
        });
        const evalsRoot = path.join(packageRoot, 'workflows', 'classify-task', 'evals');
        const symlinkPath = path.join(evalsRoot, 'fixtures', 'current.json');
        fs.symlinkSync('a.json', symlinkPath);
        const casePath = path.join(evalsRoot, 'symlink.case.yaml');
        const originalReadFileSync = fs.readFileSync;
        let caseReads = 0;
        const replacement = function(...args: unknown[]): unknown {
            const result: unknown = Reflect.apply(originalReadFileSync, fs, args);
            const filePath = args[0];
            if (
                typeof filePath === 'string'
                && path.resolve(filePath) === casePath
                && ++caseReads === 2
            ) {
                fs.unlinkSync(symlinkPath);
                fs.symlinkSync('b.json', symlinkPath);
            }
            return result;
        } as typeof fs.readFileSync;
        t.mock.method(fs, 'readFileSync', replacement);

        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }),
            /inputsFile does not match the validated package inventory/u,
        );
    });
});

void test('loadProjectEvalCases rejects duplicate ids across central and colocated cases', () => {
    withProject((fixture) => {
        writeFile(fixture.centralCasesDir, 'agent.case.yaml', AGENT_CASE);
        writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {
                'classify-task': {'duplicate.case.yaml': workflowCase('fetch-widget')},
            },
        });

        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: NO_FILTERS,
            }),
            /Duplicate eval case id "fetch-widget".*agent\.case\.yaml.*duplicate\.case\.yaml/u,
        );
    });
});

void test('workflow matrix supports provider filters and EVAL_AGENT selects agent subjects', () => {
    withProject((fixture) => {
        writeFile(fixture.centralCasesDir, 'agent.case.yaml', AGENT_CASE);
        writePackage({
            fixture,
            directory: 'core',
            packageName: '@sprout/workflows-core',
            workflows: {
                'classify-task': {'classify.case.yaml': workflowCase('classify-workflow')},
            },
        });

        const agentFiltered = loadProjectEvalCases({
            centralCasesDir: fixture.centralCasesDir,
            workflowCatalogRoot: fixture.catalogRoot,
            filters: {...NO_FILTERS, agents: ['eval-cli']},
        });
        assert.deepEqual(agentFiltered.map((evalCase) => evalCase.id), ['fetch-widget']);
        assert.throws(
            () => loadProjectEvalCases({
                centralCasesDir: fixture.centralCasesDir,
                workflowCatalogRoot: fixture.catalogRoot,
                filters: {
                    ...NO_FILTERS,
                    cases: ['classify-workflow'],
                    agents: ['eval-cli'],
                },
            }),
            /EVAL_CASE value\(s\) matched no eval cells.*classify-workflow/u,
        );

        const workflows = loadProjectEvalCases({
            centralCasesDir: fixture.centralCasesDir,
            workflowCatalogRoot: fixture.catalogRoot,
            filters: {
                ...NO_FILTERS,
                cases: ['classify-workflow'],
                providers: ['claude'],
            },
        });
        assert.equal(workflows[0]?.type, 'workflow');
        assert.deepEqual(workflows[0]?.matrix, {providers: ['claude']});
        assert.deepEqual(
            expandMatrix(workflows).map((cell) =>
                `${cell.subject.kind}:${cell.subject.name}/${cell.provider}`
            ),
            ['workflow:classify-task/claude'],
        );

        const agents = loadProjectEvalCases({
            centralCasesDir: fixture.centralCasesDir,
            workflowCatalogRoot: fixture.catalogRoot,
            filters: {
                ...NO_FILTERS,
                cases: ['fetch-widget'],
                agents: ['eval-api'],
                providers: ['codex'],
            },
        });
        assert.deepEqual(
            expandMatrix(agents).map((cell) =>
                `${cell.subject.kind}:${cell.subject.name}/${cell.provider}`
            ),
            ['agent:eval-api/codex'],
        );
    });
});

void test('loadCases requires every requested filter value to match a selected cell', () => {
    withCasesDir({'a.case.yaml': AGENT_CASE}, (dir) => {
        assert.throws(
            () => loadCases(dir, {...NO_FILTERS, cases: ['missing-case']}),
            /EVAL_CASE value\(s\) matched no eval cells.*missing-case/u,
        );
        assert.throws(
            () => loadCases(dir, {...NO_FILTERS, agents: ['missing-agent']}),
            /EVAL_AGENT value\(s\) matched no eval cells.*missing-agent/u,
        );
        assert.throws(
            () => loadCases(dir, {...NO_FILTERS, suites: ['missing-suite']}),
            /EVAL_SUITE value\(s\) matched no eval cells.*missing-suite/u,
        );
    });
});

void test('loadCases rejects an empty catalog and expands agent cells', () => {
    withCasesDir({}, (dir) => {
        assert.throws(() => loadCases(dir, NO_FILTERS), /No eval cells selected/u);
    });
    withCasesDir({'a.case.yaml': AGENT_CASE}, (dir) => {
        const cells = expandMatrix(loadCases(dir, NO_FILTERS));
        assert.deepEqual(
            cells.map((cell) => `${cell.subject.kind}:${cell.subject.name}/${cell.provider}`),
            [
                'agent:eval-cli/codex',
                'agent:eval-cli/claude',
                'agent:eval-api/codex',
                'agent:eval-api/claude',
            ],
        );
    });
});

void test('a pending case is validated but excluded until EVAL_INCLUDE_PENDING opts in', () => {
    const PENDING_CASE = `
id: pending-widget
description: specification for behaviour that does not exist yet
status: pending
suites: [pending-spec]
matrix: {agents: [eval-cli], providers: [codex]}
steps:
  - prompt: p
    checks:
      - {kind: envelope_success}
`;

    withCasesDir({'fetch.case.yaml': AGENT_CASE, 'pending.case.yaml': PENDING_CASE}, (dir) => {
        // Excluded by default: a strict run asserts every selected cell passes,
        // and a specification for future work would turn it red.
        const active = loadCases(dir, NO_FILTERS);
        assert.deepEqual(active.map(({id}) => id), ['fetch-widget']);

        const withPending = loadCases(dir, {...NO_FILTERS, includePending: true});
        assert.deepEqual(withPending.map(({id}) => id).sort(), ['fetch-widget', 'pending-widget']);
        assert.equal(
            withPending.find(({id}) => id === 'pending-widget')?.status,
            'pending',
        );
        // The default is carried explicitly, so a report can tell the two apart.
        assert.equal(active[0]?.status, 'active');

        // A filter that named a pending case says so rather than reporting an
        // empty selection, which would send the reader hunting for a typo.
        assert.throws(
            () => loadCases(dir, {...NO_FILTERS, cases: ['pending-widget']}),
            /Pending eval case\(s\) matched the requested filters but are excluded: pending-widget/u,
        );
        assert.throws(
            () => loadCases(dir, {...NO_FILTERS, suites: ['pending-spec']}),
            /EVAL_INCLUDE_PENDING=1/u,
        );
        assert.deepEqual(
            loadCases(dir, {...NO_FILTERS, cases: ['pending-widget'], includePending: true})
                .map(({id}) => id),
            ['pending-widget'],
        );
    });
});

void test('readFilters reads the pending opt-in and rejects anything but 1 or 0', () => {
    assert.equal(readFilters({}).includePending, false);
    assert.equal(readFilters({EVAL_INCLUDE_PENDING: ''}).includePending, false);
    assert.equal(readFilters({EVAL_INCLUDE_PENDING: '0'}).includePending, false);
    assert.equal(readFilters({EVAL_INCLUDE_PENDING: '1'}).includePending, true);
    // A typo must not read as false: running without the pending cases would be
    // indistinguishable from the flag working.
    assert.throws(
        () => readFilters({EVAL_INCLUDE_PENDING: 'true'}),
        /Invalid EVAL_INCLUDE_PENDING/u,
    );
});
