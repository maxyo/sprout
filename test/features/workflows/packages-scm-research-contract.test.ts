import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ResearchRepositoryOutputSchema} from '../../../packages/scm/src/contracts/schema-research';

void test('research results preserve revision, uncertainty and file evidence while accepting retained legacy results', () => {
    const legacy = {alias: 'console', repository: 'atlas/console', answers: [{
        questionId: 'runtime', status: 'partially_answered', answer: 'CLI migrations; scheduling is not established.',
        evidence: [{path: 'package.json', why: 'CLI commands'}], caveats: ['Deployment is outside this checkout.'],
    }]};
    assert.deepEqual(ResearchRepositoryOutputSchema.parse(legacy), legacy);
    const result = {...legacy, observation: {
        repository: 'atlas/console', repositoryExternalId: '123', repositoryPath: 'atlas/console',
        defaultBranch: 'main', targetBranch: 'main', baseSha: 'a'.repeat(40), branchName: 'main',
        branchExists: true, headSha: 'a'.repeat(40), existingPullRequest: null,
    }, orientation: {
        summary: 'CLI database migrations.', entryPoints: [{repositoryAlias: 'console', path: 'package.json', role: 'Commands'}],
        conventions: [], testLayout: 'No tests found.', openQuestions: ['How is it scheduled?'],
        repositorySummaries: [{alias: 'console', summary: 'CLI migrations'}],
    }};
    assert.deepEqual(ResearchRepositoryOutputSchema.parse(result), result);
    assert.equal(ResearchRepositoryOutputSchema.safeParse({...result, observation: {...result.observation, baseSha: 'main'}}).success, false);
});
