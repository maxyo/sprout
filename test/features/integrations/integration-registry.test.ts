import assert from 'node:assert/strict';
import {test} from 'node:test';
import {IntegrationRegistryService} from '../../../src/features/integrations/core/integration-registry.service';
import type {IntegrationProviderRegistration} from '../../../src/features/integrations/core/integration-provider.types';

void test('IntegrationRegistryService publishes one immutable sorted snapshot per activation', () => {
    const connector = {};
    const registrations: IntegrationProviderRegistration[] = [
        {
            id: 'jira',
            label: 'Jira',
            order: 20,
            capabilities: {repositoryAuth: false},
            connector,
        },
        {
            id: 'gitlab',
            label: 'GitLab',
            order: 10,
            capabilities: {repositoryAuth: true},
            connector: {},
        },
    ];
    const registry = new IntegrationRegistryService();

    assert.deepEqual(registry.listProviderIds(), []);
    registry.activate('catalog-a', registrations);
    registrations[0].label = 'Mutated Jira';
    registrations[0].capabilities!.repositoryAuth = true;

    const providers = registry.listProviders();
    assert.deepEqual(registry.listProviderIds(), ['gitlab', 'jira']);
    assert.equal(registry.get('jira')?.label, 'Jira');
    assert.equal(registry.get('jira')?.capabilities?.repositoryAuth, false);
    assert.equal(registry.getConnector('jira'), connector);
    assert.equal(registry.labelFor('gitlab'), 'GitLab');
    assert.equal(registry.isKnownProvider('jira'), true);
    assert.equal(registry.isKnownProvider('bad id'), false);
    assert.equal(Object.isFrozen(providers), true);
    assert.equal(Object.isFrozen(providers[0]), true);
    assert.equal(Object.isFrozen(providers[0].capabilities), true);
});

void test('IntegrationRegistryService validates provider IDs and duplicate IDs before publication', () => {
    const registry = new IntegrationRegistryService();

    assert.throws(
        () => registry.activate('catalog-a', [
            {id: 'jira', label: 'Jira', connector: {}},
            {id: 'jira', label: 'Other Jira', connector: {}},
        ]),
        /Duplicate integration provider id "jira"/u,
    );
    assert.deepEqual(registry.listProviderIds(), []);
    assert.throws(
        () => registry.activate('catalog-b', [
            {id: 'Bad ID', label: 'Bad', connector: {}},
        ]),
        /Invalid/u,
    );
    assert.throws(
        () => registry.activate(' ', []),
        /activation digest must not be empty/u,
    );
});

void test('IntegrationRegistryService never mutates an already-published digest', () => {
    const registry = new IntegrationRegistryService();
    registry.activate('catalog-a', [{id: 'jira', label: 'Jira', connector: {}}]);

    registry.activate('catalog-a', [{id: 'gitlab', label: 'GitLab', connector: {}}]);
    assert.deepEqual(registry.listProviderIds(), ['jira']);

    registry.activate('catalog-b', [{id: 'gitlab', label: 'GitLab', connector: {}}]);
    assert.deepEqual(registry.listProviderIds(), ['gitlab']);
});
