import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    EgressRuleSchema,
    ManagedRuntimeNetworkSchema,
    classifyEgressHost,
    isEgressAllowListSubset,
    matchesEgressAllowList,
    normalizeEgressRules,
    type EgressRule,
} from '../../../src/features/agents/llm/executors/runtime/egress/egress-policy.schema';
import {
    DEFAULT_MANAGED_RUNTIME_POLICY,
    resolveManagedRuntimeNetwork,
} from '../../../src/features/agents/llm/executors/runtime/runtime-policy';
import {
    resolveInfrastructureEgressEndpoints,
    resolveProviderEgressEndpoints,
} from '../../../src/features/agents/llm/executors/runtime/egress/provider-endpoints';
import type {ManagedRuntimePolicy} from '../../../src/shared/contracts/app.types';

function rules(...specs: Array<{host: string; ports?: number[]}>): EgressRule[] {
    return specs.map((spec) => EgressRuleSchema.parse(spec));
}

function policyWith(network: unknown): ManagedRuntimePolicy {
    return {...DEFAULT_MANAGED_RUNTIME_POLICY, network: ManagedRuntimeNetworkSchema.parse(network)};
}

const DENIAL = /^Error: Managed runtime policy denies the requested network egress\.$/;

void test('egress host forms are classified and malformed ones rejected', () => {
    assert.equal(classifyEgressHost('example.com'), 'domain');
    assert.equal(classifyEgressHost('localhost'), 'domain');
    assert.equal(classifyEgressHost('*.example.com'), 'wildcard');
    assert.equal(classifyEgressHost('10.0.0.1'), 'ip');
    assert.equal(classifyEgressHost('10.0.0.0/8'), 'cidr');

    for (const invalid of ['', '*', '**.example.com', 'http://example.com', 'a.*.com',
        '10.0.0.256', '10.0.0.0/33', 'example .com', 'exa_mple.com', '1.2.3']) {
        assert.equal(classifyEgressHost(invalid), null, `${invalid} must not classify`);
    }
});

void test('egress rule schema lowercases hosts, defaults the port, and bounds the input', () => {
    assert.deepEqual(EgressRuleSchema.parse({host: 'API.Example.COM'}), {
        host: 'api.example.com',
        ports: [443],
    });
    assert.throws(() => EgressRuleSchema.parse({host: 'example.com', ports: []}));
    assert.throws(() => EgressRuleSchema.parse({host: 'example.com', ports: [0]}));
    assert.throws(() => EgressRuleSchema.parse({host: 'example.com', ports: [70000]}));
    assert.throws(() => EgressRuleSchema.parse({host: 'example.com', extra: true}));
});

void test('allow list matching honours exact hosts, wildcards, IPs, CIDRs and ports', () => {
    const allow = rules(
        {host: 'exact.example.com'},
        {host: '*.wild.example.com', ports: [443, 8443]},
        {host: '198.51.100.7'},
        {host: '203.0.113.0/24', ports: [80]},
    );

    assert.equal(matchesEgressAllowList(allow, 'exact.example.com', 443), true);
    assert.equal(matchesEgressAllowList(allow, 'EXACT.example.com', 443), true);
    assert.equal(matchesEgressAllowList(allow, 'exact.example.com', 8443), false);
    assert.equal(matchesEgressAllowList(allow, 'sub.exact.example.com', 443), false);

    assert.equal(matchesEgressAllowList(allow, 'a.wild.example.com', 8443), true);
    assert.equal(matchesEgressAllowList(allow, 'deep.a.wild.example.com', 443), true);
    // A wildcard grants subdomains, never the apex it is written against.
    assert.equal(matchesEgressAllowList(allow, 'wild.example.com', 443), false);
    assert.equal(matchesEgressAllowList(allow, 'notwild.example.com', 443), false);

    assert.equal(matchesEgressAllowList(allow, '198.51.100.7', 443), true);
    assert.equal(matchesEgressAllowList(allow, '198.51.100.8', 443), false);
    assert.equal(matchesEgressAllowList(allow, '203.0.113.99', 80), true);
    assert.equal(matchesEgressAllowList(allow, '203.0.114.1', 80), false);
});

void test('normalizeEgressRules merges duplicate hosts and yields a stable order', () => {
    assert.deepEqual(
        normalizeEgressRules(rules(
            {host: 'b.example.com', ports: [443]},
            {host: 'A.example.com', ports: [8443]},
            {host: 'a.example.com', ports: [443]},
        )),
        [
            {host: 'a.example.com', ports: [443, 8443]},
            {host: 'b.example.com', ports: [443]},
        ],
    );
});

void test('subset check accepts narrowing and rejects widening', () => {
    const base = rules({host: '*.example.com', ports: [443]}, {host: '10.0.0.0/8', ports: [443, 22]});

    assert.equal(isEgressAllowListSubset(base, rules({host: 'api.example.com'})), true);
    assert.equal(isEgressAllowListSubset(base, rules({host: '10.1.0.0/16', ports: [22]})), true);
    assert.equal(isEgressAllowListSubset(base, []), true);

    assert.equal(isEgressAllowListSubset(base, rules({host: 'example.com'})), false);
    assert.equal(isEgressAllowListSubset(base, rules({host: 'api.other.com'})), false);
    assert.equal(isEgressAllowListSubset(base, rules({host: 'api.example.com', ports: [8443]})), false);
    assert.equal(isEgressAllowListSubset(base, rules({host: '10.0.0.0/7', ports: [22]})), false);
});

void test('an agent that requests nothing inherits the host network policy', () => {
    const policy = policyWith({mode: 'restricted', allow: [{host: 'a.example.com'}]});
    assert.deepEqual(resolveManagedRuntimeNetwork(policy, undefined), policy.network);
    assert.deepEqual(resolveManagedRuntimeNetwork(policyWith({mode: 'open'}), undefined), {mode: 'open'});
});

void test('an agent may narrow the host network policy in every direction that is stricter', () => {
    const open = policyWith({mode: 'open'});
    assert.deepEqual(resolveManagedRuntimeNetwork(open, {mode: 'none'}), {mode: 'none'});

    // Declaring an allow list under an open host ceiling switches that agent to restricted.
    const narrowed = resolveManagedRuntimeNetwork(open, {
        mode: 'restricted',
        allow: [{host: 'api.example.com'}],
    });
    assert.equal(narrowed.mode, 'restricted');
    assert.deepEqual(
        narrowed.mode === 'restricted' ? narrowed.allow : null,
        [{host: 'api.example.com', ports: [443]}],
    );

    const restricted = policyWith({mode: 'restricted', allow: [{host: '*.example.com'}]});
    assert.deepEqual(resolveManagedRuntimeNetwork(restricted, {mode: 'none'}), {mode: 'none'});
    const subset = resolveManagedRuntimeNetwork(restricted, {
        mode: 'restricted',
        allow: [{host: 'api.example.com'}],
    });
    assert.deepEqual(
        subset.mode === 'restricted' ? subset.allow : null,
        [{host: 'api.example.com', ports: [443]}],
    );
});

void test('every widening request is refused fail-closed with a fixed message', () => {
    const none = policyWith({mode: 'none'});
    assert.throws(() => resolveManagedRuntimeNetwork(none, {mode: 'open'}), DENIAL);
    assert.throws(() => resolveManagedRuntimeNetwork(none, {mode: 'restricted', allow: []}), DENIAL);

    const restricted = policyWith({mode: 'restricted', allow: [{host: '*.example.com'}]});
    assert.throws(() => resolveManagedRuntimeNetwork(restricted, {mode: 'open'}), DENIAL);
    assert.throws(
        () => resolveManagedRuntimeNetwork(restricted, {mode: 'restricted', allow: [{host: 'other.test'}]}),
        DENIAL,
    );
    assert.throws(
        () => resolveManagedRuntimeNetwork(restricted, {
            mode: 'restricted',
            allow: [{host: 'api.example.com', ports: [22]}],
        }),
        DENIAL,
    );
    // Approval expansion cannot be granted to an agent whose host ceiling forbids it.
    assert.throws(
        () => resolveManagedRuntimeNetwork(restricted, {
            mode: 'restricted',
            allow: [],
            approvalExpandable: true,
        }),
        DENIAL,
    );
    assert.throws(
        () => resolveManagedRuntimeNetwork(
            policyWith({mode: 'restricted', allow: [], approvalExpandable: true, approvalMaxRules: 2}),
            {mode: 'restricted', allow: [], approvalExpandable: true, approvalMaxRules: 8},
        ),
        DENIAL,
    );
});

void test('a malformed network request is refused rather than ignored', () => {
    const open = policyWith({mode: 'open'});
    for (const request of ['bridge', 'none', {mode: 'host'}, {mode: 'restricted', allow: [{host: '*'}]}]) {
        assert.throws(() => resolveManagedRuntimeNetwork(open, request), DENIAL);
    }
});

void test('provider endpoints are derived per provider and follow the codex base url', () => {
    assert.deepEqual(
        resolveProviderEgressEndpoints('claude', {}).map((rule) => rule.host),
        ['api.anthropic.com'],
    );
    assert.deepEqual(
        resolveProviderEgressEndpoints('codex', {}).map((rule) => rule.host),
        ['api.openai.com'],
    );
    assert.deepEqual(
        resolveProviderEgressEndpoints('codex', {
            codexApiBaseUrl: 'https://gateway.internal.example/v1',
        }).map((rule) => rule.host),
        ['api.openai.com', 'gateway.internal.example'],
    );
});

void test('a provider endpoint override replaces the defaults instead of merging with them', () => {
    assert.deepEqual(
        resolveProviderEgressEndpoints('claude', {
            overrides: {claude: rules({host: 'anthropic.proxy.internal'})},
        }).map((rule) => rule.host),
        ['anthropic.proxy.internal'],
    );
});

void test('infrastructure endpoints come from npm registries and MCP servers', () => {
    const resolved = resolveInfrastructureEgressEndpoints({
        noProxyHosts: ['registry.npmjs.org', '.artifactory.example', 'localhost', '127.0.0.1', 'bad host'],
        mcpServers: [{name: 'x', url: 'https://mcp.example.com/sse', transport: 'http', authorization: {type: 'none'}}],
    });
    assert.deepEqual(resolved.map((rule) => rule.host), [
        '*.artifactory.example',
        'mcp.example.com',
        'registry.npmjs.org',
    ]);
});

// The SCM address belongs to a per-user integration connection, so the host cannot know it.
// A restricted deployment lists its own SCM hosts in `llm.runtimePolicy.network.allow`.
void test('infrastructure endpoints never auto-allow an SCM host', () => {
    const resolved = resolveInfrastructureEgressEndpoints({
        noProxyHosts: ['registry.npmjs.org'],
        mcpServers: [],
    });
    assert.deepEqual(resolved.map((rule) => rule.host), ['registry.npmjs.org']);
});
