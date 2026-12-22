import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AgentEgressRegistry} from '../../../src/features/agents/llm/executors/runtime/egress/agent-egress.registry';
import {AgentEgressService} from '../../../src/features/agents/llm/executors/runtime/egress/agent-egress.service';
import {EgressToolGroup} from '../../../src/features/agents/llm/executors/runtime/egress/egress-tools.group';
import {ManagedRuntimeNetworkSchema} from '../../../src/features/agents/llm/executors/runtime/egress/egress-policy.schema';
import {getDefaultRuntime} from '../../../src/features/agents/llm/executors/runtime/helpers';
import {TOOL_METADATA_KEY} from '../../../src/features/mcp/tools/tool-group';
import type {ToolMetadata} from '../../../src/features/mcp/tools/tool-group';
import type {McpToolContext} from '@sprout/sdk';

function context(scopeId?: string): McpToolContext {
    return {agentName: 'developer', ...(scopeId ? {scopeId} : {})};
}

async function withRestrictedRun(
    network: unknown,
    body: (deps: {registry: AgentEgressRegistry; tools: EgressToolGroup; runId: string}) => Promise<void>,
): Promise<void> {
    const sessionsDir = mkdtempSync(path.join(tmpdir(), 'sprout-egress-approval-'));
    const registry = new AgentEgressRegistry();
    const runtime = {...getDefaultRuntime(), sessionsDir};
    const grant = await new AgentEgressService(runtime, registry).provision({
        runId: 'run-approval',
        provider: 'claude',
        network: ManagedRuntimeNetworkSchema.parse(network),
    });
    try {
        await body({registry, tools: new EgressToolGroup(registry), runId: 'run-approval'});
    } finally {
        await grant.release();
        rmSync(sessionsDir, {recursive: true, force: true});
    }
}

const SEALED = {
    mode: 'restricted',
    allow: [],
    providerEndpoints: false,
    infrastructureEndpoints: false,
} as const;

void test('the network access tool declares its exact canonical metadata', () => {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        EgressToolGroup.prototype,
        'requestNetworkAccess',
    ) as ToolMetadata | undefined;
    if (!metadata) throw new Error('request_network_access metadata is missing');
    assert.equal(metadata.name, 'request_network_access');
    assert.equal(metadata.effect, 'mutation');
    assert.equal(metadata.idempotent, true);
    assert.deepEqual(metadata.surfaces, ['agent']);
    assert.equal(metadata.approvalFloor, 'critical');
    assert.equal(metadata.approval, undefined);
    assert.equal(metadata.annotations?.readOnlyHint, false);
    if (!metadata.input || !metadata.output) {
        throw new Error('request_network_access requires exact input and output schemas');
    }
    assert.equal(metadata.input.safeParse({
        host: 'api.example.com',
        reason: 'The current task requires this public API.',
    }).success, true);
    assert.equal(metadata.output.safeParse({granted: true, detail: 'Allowed.'}).success, true);
    assert.equal(metadata.output.safeParse({
        granted: true,
        detail: 'Allowed.',
        unexpected: true,
    }).success, false);
});

void test('an approved request widens the live grant for the rest of the run', async () => {
    await withRestrictedRun({...SEALED, approvalExpandable: true}, async ({registry, tools}) => {
        assert.equal(registry.allows('run-approval', 'granted.example.com', 443), false);

        const result = await tools.requestNetworkAccess(
            {host: 'granted.example.com', reason: 'The task requires reading the public changelog.'},
            context('run-approval'),
        );

        assert.equal(result.granted, true);
        assert.equal(registry.allows('run-approval', 'granted.example.com', 443), true);
        // Only the host that was asked for; nothing adjacent comes along with it.
        assert.equal(registry.allows('run-approval', 'other.example.com', 443), false);
        assert.equal(registry.allows('run-approval', 'granted.example.com', 8443), false);
    });
});

void test('repeating the same network request does not consume another expansion slot', async () => {
    await withRestrictedRun(
        {...SEALED, approvalExpandable: true, approvalMaxRules: 2},
        async ({registry, tools}) => {
            const request = {
                host: 'one.example.com',
                reason: 'Needed for the task at hand, see the plan step.',
            };
            const first = await tools.requestNetworkAccess(request, context('run-approval'));
            const repeated = await tools.requestNetworkAccess(request, context('run-approval'));
            const secondRule = await tools.requestNetworkAccess({
                host: 'two.example.com',
                reason: 'Needed for the task at hand, see the plan step.',
            }, context('run-approval'));

            assert.equal(first.granted, true);
            assert.equal(repeated.granted, true);
            assert.match(repeated.detail, /already allowed/);
            assert.equal(secondRule.granted, true);
            assert.equal(registry.allows('run-approval', 'one.example.com', 443), true);
            assert.equal(registry.allows('run-approval', 'two.example.com', 443), true);
        },
    );
});

// The decisive control: the host runtime policy, which no agent or workflow can set.
void test('expansion is refused when the host policy did not opt in, even after approval', async () => {
    await withRestrictedRun({...SEALED, approvalExpandable: false}, async ({registry, tools}) => {
        const result = await tools.requestNetworkAccess(
            {host: 'granted.example.com', reason: 'The task requires reading the public changelog.'},
            context('run-approval'),
        );
        assert.equal(result.granted, false);
        assert.match(result.detail, /does not allow expanding/);
        assert.equal(registry.allows('run-approval', 'granted.example.com', 443), false);
    });
});

void test('expansion stops at the configured per-run limit', async () => {
    await withRestrictedRun(
        {...SEALED, approvalExpandable: true, approvalMaxRules: 2},
        async ({registry, tools}) => {
            for (const host of ['one.example.com', 'two.example.com']) {
                const granted = await tools.requestNetworkAccess(
                    {host, reason: 'Needed for the task at hand, see the plan step.'},
                    context('run-approval'),
                );
                assert.equal(granted.granted, true, host);
            }
            const refused = await tools.requestNetworkAccess(
                {host: 'three.example.com', reason: 'Needed for the task at hand, see the plan step.'},
                context('run-approval'),
            );
            assert.equal(refused.granted, false);
            assert.match(refused.detail, /already used its 2 network access grants/);
            assert.equal(registry.allows('run-approval', 'three.example.com', 443), false);
        },
    );
});

void test('a run without a restricted gateway has nothing to expand', async () => {
    const registry = new AgentEgressRegistry();
    const tools = new EgressToolGroup(registry);
    for (const scope of [undefined, 'unknown-run']) {
        const result = await tools.requestNetworkAccess(
            {host: 'granted.example.com', reason: 'Needed for the task at hand, see the plan step.'},
            context(scope),
        );
        assert.equal(result.granted, false);
        assert.match(result.detail, /no restricted egress gateway/);
    }
});

void test('releasing a run drops its grant from the registry', async () => {
    const sessionsDir = mkdtempSync(path.join(tmpdir(), 'sprout-egress-release-'));
    const registry = new AgentEgressRegistry();
    try {
        const grant = await new AgentEgressService({...getDefaultRuntime(), sessionsDir}, registry).provision({
            runId: 'run-release',
            provider: 'claude',
            network: ManagedRuntimeNetworkSchema.parse({...SEALED, approvalExpandable: true}),
        });
        assert.equal(registry.isRestricted('run-release'), true);
        await grant.release();
        assert.equal(registry.isRestricted('run-release'), false);
        assert.deepEqual(
            registry.expand('run-release', [{host: 'late.example.com', ports: [443]}]),
            {status: 'no_active_run'},
        );
    } finally {
        rmSync(sessionsDir, {recursive: true, force: true});
    }
});
