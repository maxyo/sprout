import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    IntegrationConnectionReferenceSchema,
    IntegrationConnectionSelectionMapSchema,
    IntegrationConnectionSelectionErrorCodeSchema,
    IntegrationConnectionSelectorSchema,
    TrustedInteractiveIntegrationConnectionSelectorSchema,
    WorkflowCredentialSelectionSchema,
    type IntegrationConnectionScope,
} from '@sprout/sdk';
import {
    IntegrationConnectionResolutionRequestSchema,
    InternalIntegrationConnectionCandidateSchema,
    resolveIntegrationConnectionCandidates,
    type IntegrationConnectionResolutionRequest,
    type InternalIntegrationConnectionCandidate,
    type InternalIntegrationConnectionState,
} from '../../../src/features/integrations/core';

const USER_SCOPE: IntegrationConnectionScope = {kind: 'user', id: 'user-1'};

void test('workflow launch connection selections are exact bounded provider-to-ref maps', () => {
    assert.deepEqual(
        IntegrationConnectionSelectionMapSchema.parse({
            jira: 'conn_ref_001',
            gitlab: 'conn_ref_002',
        }),
        {jira: 'conn_ref_001', gitlab: 'conn_ref_002'},
    );
    assert.equal(
        IntegrationConnectionSelectionMapSchema.safeParse({'Jira Cloud': 'conn_ref_001'}).success,
        false,
    );
    assert.equal(
        IntegrationConnectionSelectionMapSchema.safeParse({jira: 'short'}).success,
        false,
    );
    assert.equal(
        IntegrationConnectionSelectionMapSchema.safeParse(Object.fromEntries(
            Array.from({length: 64}, (_, index) => [`provider-${index}`, `connection-ref-${index}`]),
        )).success,
        true,
    );
    assert.equal(
        IntegrationConnectionSelectionMapSchema.safeParse(Object.fromEntries(
            Array.from({length: 65}, (_, index) => [`provider-${index}`, `connection-ref-${index}`]),
        )).success,
        false,
    );
});

void test('legacy workflow credential selection semantics remain unchanged', () => {
    assert.deepEqual(
        WorkflowCredentialSelectionSchema.parse({
            jira: {source: 'user'},
            scm: {alias: 'team-scm', scope: 'repository:read', fallback: 'user'},
        }),
        {
            jira: {source: 'user'},
            scm: {source: 'team', alias: 'team-scm', scope: 'repository:read', fallback: 'user'},
        },
    );
    assert.equal(WorkflowCredentialSelectionSchema.safeParse({jira: {connectionRef: 'conn_ref_001'}}).success, false);
    assert.equal(WorkflowCredentialSelectionSchema.safeParse({jira: {connectionAlias: 'Primary Jira'}}).success, false);
});

void test('connection selectors distinguish canonical references from trusted interactive aliases', () => {
    assert.deepEqual(
        IntegrationConnectionSelectorSchema.parse({provider: 'jira', scope: USER_SCOPE}),
        {provider: 'jira', scope: USER_SCOPE},
    );
    assert.deepEqual(
        IntegrationConnectionReferenceSchema.parse({
            provider: 'jira',
            scope: USER_SCOPE,
            connectionRef: 'conn_ref_001',
        }),
        {provider: 'jira', scope: USER_SCOPE, connectionRef: 'conn_ref_001'},
    );
    assert.equal(
        IntegrationConnectionReferenceSchema.safeParse({provider: 'jira', scope: USER_SCOPE}).success,
        false,
    );
    assert.equal(
        IntegrationConnectionSelectorSchema.safeParse({
            provider: 'jira',
            scope: USER_SCOPE,
            connectionAlias: 'Primary Jira',
        }).success,
        false,
    );
    assert.deepEqual(
        TrustedInteractiveIntegrationConnectionSelectorSchema.parse({
            provider: 'jira',
            scope: USER_SCOPE,
            connectionAlias: 'Primary Jira',
        }),
        {provider: 'jira', scope: USER_SCOPE, connectionAlias: 'Primary Jira'},
    );
    assert.equal(
        TrustedInteractiveIntegrationConnectionSelectorSchema.safeParse({
            provider: 'jira',
            scope: USER_SCOPE,
            connectionRef: 'conn_ref_001',
            connectionAlias: 'Primary Jira',
        }).success,
        false,
    );
});

void test('connection selectors validate provider and scope and reject secret-bearing fields', () => {
    assert.equal(
        IntegrationConnectionSelectorSchema.safeParse({provider: 'Jira Cloud', scope: USER_SCOPE}).success,
        false,
    );
    assert.equal(
        IntegrationConnectionSelectorSchema.safeParse({provider: 'jira', scope: {kind: 'organization', id: 'org-1'}}).success,
        false,
    );
    assert.equal(
        IntegrationConnectionSelectorSchema.safeParse({provider: 'jira', scope: {kind: 'user', id: ''}}).success,
        false,
    );

    for (const field of ['connectionId', 'accessToken', 'refreshToken', 'password', 'dsn', 'url']) {
        assert.equal(
            IntegrationConnectionReferenceSchema.safeParse({
                provider: 'jira',
                scope: USER_SCOPE,
                connectionRef: 'conn_ref_001',
                [field]: 'must-not-be-accepted',
            }).success,
            false,
            field,
        );
    }

    assert.equal(
        InternalIntegrationConnectionCandidateSchema.safeParse({
            ...connection(),
            accessToken: 'must-not-be-accepted',
        }).success,
        false,
    );
});

void test('single legacy candidate resolves without an explicit ref while multiple candidates fail closed', () => {
    const request = canonicalRequest();
    const single = resolveIntegrationConnectionCandidates(request, [connection()]);
    assert.equal(single.ok, true);
    if (single.ok) assert.equal(single.connection.connectionId, 'internal-1');

    assertResolutionCode(
        resolveIntegrationConnectionCandidates(request, [connection(), connection({connectionRef: 'conn_ref_002'})]),
        'connection_ambiguous',
    );
    assertResolutionCode(
        resolveIntegrationConnectionCandidates(canonicalRequest({requireExplicitSelection: true}), [connection()]),
        'connection_required',
    );
});

void test('trusted interactive aliases resolve exactly and never choose among duplicate aliases', () => {
    const request = IntegrationConnectionResolutionRequestSchema.parse({
        origin: 'trusted_interactive',
        selector: {provider: 'jira', scope: USER_SCOPE, connectionAlias: 'Primary Jira'},
    });
    const resolved = resolveIntegrationConnectionCandidates(request, [
        connection({connectionAlias: 'Secondary Jira'}),
        connection({connectionRef: 'conn_ref_002', connectionAlias: 'Primary Jira'}),
    ]);
    assert.equal(resolved.ok, true);
    if (resolved.ok) assert.equal(resolved.connection.reference.connectionRef, 'conn_ref_002');

    assertResolutionCode(
        resolveIntegrationConnectionCandidates(request, [
            connection({connectionAlias: 'Primary Jira'}),
            connection({connectionRef: 'conn_ref_002', connectionAlias: 'Primary Jira'}),
        ]),
        'connection_ambiguous',
    );
});

void test('connection resolution exposes stable fail-closed error codes without aliases or internal ids', () => {
    const selectedRequest = canonicalRequest({connectionRef: 'conn_ref_001'});
    const cases: Array<{
        expected: Parameters<typeof assertResolutionCode>[1];
        request?: IntegrationConnectionResolutionRequest;
        candidates: InternalIntegrationConnectionCandidate[];
    }> = [
        {expected: 'connection_unavailable', candidates: []},
        {
            expected: 'connection_provider_mismatch',
            candidates: [connection({provider: 'scm'})],
        },
        {
            expected: 'connection_scope_mismatch',
            candidates: [connection({scope: {kind: 'team', id: 'team-1'}})],
        },
        {expected: 'connection_disabled', candidates: [connection({state: 'disabled'})]},
        {expected: 'connection_unavailable', candidates: [connection({state: 'unavailable'})]},
        {expected: 'connection_not_allowed', candidates: [connection({allowed: false})]},
        {
            expected: 'connection_capability_denied',
            request: canonicalRequest({connectionRef: 'conn_ref_001', requiredCapabilities: ['issues:write']}),
            candidates: [connection({capabilities: ['issues:read']})],
        },
    ];

    assert.deepEqual(IntegrationConnectionSelectionErrorCodeSchema.options, [
        'connection_required',
        'connection_ambiguous',
        'connection_unavailable',
        'connection_not_allowed',
        'connection_provider_mismatch',
        'connection_scope_mismatch',
        'connection_disabled',
        'connection_capability_denied',
    ]);
    for (const entry of cases) {
        const result = resolveIntegrationConnectionCandidates(entry.request ?? selectedRequest, entry.candidates);
        assertResolutionCode(result, entry.expected);
        if (!result.ok) {
            assert.equal('connectionAlias' in result.error, false);
            assert.equal('connectionId' in result.error, false);
        }
    }
});

function canonicalRequest(overrides: {
    connectionRef?: string;
    requiredCapabilities?: string[];
    requireExplicitSelection?: boolean;
} = {}): IntegrationConnectionResolutionRequest {
    return IntegrationConnectionResolutionRequestSchema.parse({
        origin: 'canonical',
        selector: {
            provider: 'jira',
            scope: USER_SCOPE,
            ...(overrides.connectionRef ? {connectionRef: overrides.connectionRef} : {}),
        },
        ...(overrides.requiredCapabilities ? {requiredCapabilities: overrides.requiredCapabilities} : {}),
        ...(overrides.requireExplicitSelection === undefined
            ? {}
            : {requireExplicitSelection: overrides.requireExplicitSelection}),
    });
}

function connection(overrides: {
    connectionRef?: string;
    connectionAlias?: string;
    provider?: string;
    scope?: IntegrationConnectionScope;
    state?: InternalIntegrationConnectionState;
    capabilities?: string[];
    allowed?: boolean;
} = {}): InternalIntegrationConnectionCandidate {
    const provider = overrides.provider ?? 'jira';
    return InternalIntegrationConnectionCandidateSchema.parse({
        connectionId: 'internal-1',
        reference: {
            provider,
            scope: overrides.scope ?? USER_SCOPE,
            connectionRef: overrides.connectionRef ?? 'conn_ref_001',
        },
        packageBinding: {
            packageName: `@sprout/${provider}`,
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: `sha256:${'1'.repeat(64)}`,
        },
        ...(overrides.connectionAlias ? {connectionAlias: overrides.connectionAlias} : {}),
        state: overrides.state ?? 'enabled',
        capabilities: overrides.capabilities ?? ['issues:read'],
        allowed: overrides.allowed ?? true,
    });
}

function assertResolutionCode(
    result: ReturnType<typeof resolveIntegrationConnectionCandidates>,
    expected: 'connection_required'
        | 'connection_ambiguous'
        | 'connection_unavailable'
        | 'connection_not_allowed'
        | 'connection_provider_mismatch'
        | 'connection_scope_mismatch'
        | 'connection_disabled'
        | 'connection_capability_denied',
): void {
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, expected);
}
