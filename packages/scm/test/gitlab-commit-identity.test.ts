import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gitLabCommitIdentity} from '../src/integrations/gitlab/client';
import {GitLabIntegrationProvider} from '../src/integrations/gitlab/integration.provider';
import type {GitLabApiService} from '../src/integrations/gitlab/gitlab-api.service';

void test('GitLab commit identity uses the account commit email and falls back to its primary email', () => {
    assert.deepEqual(gitLabCommitIdentity({username: 'owner', name: 'Owner', email: 'primary@example.test', commit_email: 'commit@example.test'}), {name: 'Owner', email: 'commit@example.test'});
    assert.deepEqual(gitLabCommitIdentity({username: 'owner', email: 'primary@example.test'}), {name: 'owner', email: 'primary@example.test'});
    assert.throws(() => gitLabCommitIdentity({username: 'owner'}), /did not provide a commit email/u);
    assert.throws(() => gitLabCommitIdentity({username: 'owner', email: 'invalid'}));
});

void test('GitLab read auth does not request account details; commit auth requires the account identity', async () => {
    let lookups = 0;
    const provider = new GitLabIntegrationProvider({create: () => ({commitIdentity: async () => {
        lookups++;
        return {name: 'Owner', email: 'owner@example.test'};
    }})} as unknown as GitLabApiService);
    const context = {
        integration: {config: {baseUrl: 'https://gitlab.example.test'}, credential: {authType: 'pat_bearer', accessToken: 'test-secret'}},
        host: {}, signal: new AbortController().signal,
    } as unknown as Parameters<GitLabIntegrationProvider['resolveRepositoryAuth']>[1];
    const repositoryUrl = 'https://gitlab.example.test/group/project.git';
    assert.deepEqual(await provider.resolveRepositoryAuth({repositoryUrl}, context), {kind: 'git_http', username: 'oauth2', password: 'test-secret'});
    assert.equal(lookups, 0);
    assert.deepEqual((await provider.resolveRepositoryAuth({repositoryUrl, purpose: 'commit'}, context)).commitIdentity, {name: 'Owner', email: 'owner@example.test'});
    assert.equal(lookups, 1);
    await assert.rejects(provider.resolveRepositoryAuth({repositoryUrl: 'https://other.example.test/group/project.git', purpose: 'commit'}, context));
    assert.equal(lookups, 1);
});
