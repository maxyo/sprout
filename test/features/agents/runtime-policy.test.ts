import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    DEFAULT_MANAGED_RUNTIME_POLICY,
    formatDockerMemoryLimit,
    parseManagedRuntimePolicy,
} from '../../../src/features/agents/llm/executors/runtime/runtime-policy';

void test('managed runtime policy accepts only resource and network capabilities', () => {
    const policy = parseManagedRuntimePolicy({
        resources: {memoryBytes: 805306368, mcplsMemoryBytes: 1073741824, pidsLimit: 128},
        network: {mode: 'none'},
    });

    assert.equal(formatDockerMemoryLimit(policy.resources.memoryBytes), '805306368');
    assert.equal(policy.resources.shmBytes, 67108864);
    assert.deepEqual(policy.network, {mode: 'none'});
});

void test('managed runtime policy accepts an explicit shared-memory limit', () => {
    const policy = parseManagedRuntimePolicy({
        resources: {
            memoryBytes: 805306368,
            mcplsMemoryBytes: 1073741824,
            shmBytes: 536870912,
            pidsLimit: 128,
        },
        network: {mode: 'none'},
    });

    assert.equal(policy.resources.shmBytes, 536870912);
});

void test('managed runtime policy accepts a restricted network with an allow list', () => {
    const policy = parseManagedRuntimePolicy({
        ...DEFAULT_MANAGED_RUNTIME_POLICY,
        network: {
            mode: 'restricted',
            allow: [{host: 'Registry.Example.COM'}, {host: '10.0.0.0/8', ports: [443, 8443]}],
        },
    });

    assert.equal(policy.network.mode, 'restricted');
    assert.deepEqual(policy.network.mode === 'restricted' ? policy.network.allow : null, [
        {host: 'registry.example.com', ports: [443]},
        {host: '10.0.0.0/8', ports: [443, 8443]},
    ]);
    assert.equal(policy.network.mode === 'restricted' ? policy.network.approvalExpandable : null, false);
});

void test('managed runtime policy rejects arbitrary flags privileged modes host namespaces and mounts fail-closed', () => {
    const forbiddenOverrides = [
        {runtimeFlags: ['--privileged']},
        {privileged: true},
        {network: 'host'},
        {pidNamespace: 'host'},
        {mounts: ['/etc:/host']},
        {storage: []},
        {allowedSandboxes: ['docker']},
    ];

    for (const override of forbiddenOverrides) {
        assert.throws(
            () => parseManagedRuntimePolicy({...DEFAULT_MANAGED_RUNTIME_POLICY, ...override}),
            /^Error: Invalid managed runtime policy; unsafe or unsupported capability requested\.$/,
        );
    }
});

void test('managed runtime policy rejects flag injection without reflecting secrets or mount paths', () => {
    const secret = 'glpat-never-log-this';
    const mount = '/private/credentials:/root/.ssh';
    let message = '';
    try {
        parseManagedRuntimePolicy({
            ...DEFAULT_MANAGED_RUNTIME_POLICY,
            runtimeFlags: [`--env=TOKEN=${secret}`, `--volume=${mount}`],
        });
    } catch (error) {
        message = error instanceof Error ? error.message : String(error);
    }
    assert.match(message, /Invalid managed runtime policy/);
    assert.doesNotMatch(message, new RegExp(secret));
    assert.doesNotMatch(message, /private\/credentials|--volume/);
});
