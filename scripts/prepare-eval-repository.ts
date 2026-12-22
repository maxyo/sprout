import {parseArgs} from 'node:util';
import path from 'node:path';
import {prepareEvalRepositoryFixture} from '../test/eval/overlay/src/eval/eval-repository-source';

async function main(): Promise<void> {
    const {values} = parseArgs({
        options: {
            fixture: {type: 'string'},
            repository: {type: 'string'},
            commit: {type: 'string'},
            bundle: {type: 'string'},
            source: {type: 'string'},
        },
        strict: true,
        allowPositionals: false,
    });
    if (values.fixture === undefined || values.repository === undefined || values.commit === undefined) {
        throw new Error('Usage: scripts/prepare-eval-repository.ts --fixture DIRECTORY --repository URL --commit SHA (--bundle FILE | --source LOCAL_REPOSITORY_OR_URL)');
    }
    const manifest = await prepareEvalRepositoryFixture({
        fixtureDirectory: path.resolve(values.fixture),
        repository: values.repository,
        baseCommit: values.commit,
        ...(values.bundle === undefined ? {} : {sourceBundle: values.bundle}),
        ...(values.source === undefined ? {} : {sourceRepository: values.source}),
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Eval repository preparation failed.'}\n`);
    process.exitCode = 1;
});
