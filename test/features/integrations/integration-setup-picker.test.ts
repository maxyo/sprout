import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    IntegrationSetupService,
} from '../../../src/features/integrations/core/integration-setup.service';
import type {
    IntegrationProviderRegistration,
} from '../../../src/features/integrations/core/integration-provider.types';
import type {
    IntegrationRegistryService,
} from '../../../src/features/integrations/core/integration-registry.service';
import {
    buildIntegrationPickerModal,
    readIntegrationPickerSubmission,
} from '../../../src/features/slack/ui/block-kit/integration-setup-modal';
import {VIEW_CALLBACK_IDS} from '../../../src/features/slack/ui/block-kit/ids';

const CONFIG = z.object({baseUrl: z.string().min(1)}).strict();

function registry(
    registrations: readonly Partial<IntegrationProviderRegistration>[],
): IntegrationRegistryService {
    const rows = registrations.map((registration) => ({
        connector: {},
        configSchema: CONFIG,
        capabilities: {pat: true},
        ...registration,
    })) as unknown as IntegrationProviderRegistration[];
    return {
        listProviders: () => rows,
        get: (provider: string) => rows.find((row) => row.id === provider),
        getConnector: (provider: string) => rows.find((row) => row.id === provider)?.connector,
    } as unknown as IntegrationRegistryService;
}

function pickerView(provider: string): unknown {
    return {
        state: {
            values: {
                integration_picker: {
                    integration_picker_select: {selected_option: {value: provider}},
                },
            },
        },
    };
}

void test('setup targets list every integration a user can pick, by label', () => {
    const service = new IntegrationSetupService(registry([
        {id: 'jira', label: 'Jira'},
        {id: 'gitlab', label: 'GitLab'},
        {id: 'confluence', label: 'Confluence'},
    ]));

    assert.deepEqual(service.listSetupTargets(), [
        {provider: 'confluence', label: 'Confluence'},
        {provider: 'gitlab', label: 'GitLab'},
        {provider: 'jira', label: 'Jira'},
    ]);
});

void test('an integration that cannot be described as a form is not offered', () => {
    const service = new IntegrationSetupService(registry([
        {id: 'gitlab', label: 'GitLab'},
        {id: 'legacy', label: 'Legacy', configSchema: undefined},
    ]));

    assert.deepEqual(
        service.listSetupTargets().map((target) => target.provider),
        ['gitlab'],
    );
});

void test('an OAuth-only integration is hidden while OAuth setup is disabled', () => {
    const service = new IntegrationSetupService(registry([
        {id: 'gitlab', label: 'GitLab'},
        {id: 'google-calendar', label: 'Google Calendar', capabilities: {oauth: true}},
    ]));

    assert.deepEqual(
        service.listSetupTargets().map((target) => target.provider),
        ['gitlab'],
    );
});

void test('the picker modal offers exactly the listed integrations', () => {
    const modal = buildIntegrationPickerModal([
        {provider: 'gitlab', label: 'GitLab'},
        {provider: 'jira', label: 'Jira'},
    ]) as {
        callback_id: string;
        blocks: {element: {options: {value: string; text: {text: string}}[]}}[];
    };

    assert.equal(modal.callback_id, VIEW_CALLBACK_IDS.integrationPickerSubmit);
    assert.deepEqual(
        modal.blocks[0]?.element.options.map((option) => option.value),
        ['gitlab', 'jira'],
    );
    assert.deepEqual(
        modal.blocks[0]?.element.options.map((option) => option.text.text),
        ['GitLab', 'Jira'],
    );
});

void test('the chosen integration is read back from the submitted picker', () => {
    assert.equal(readIntegrationPickerSubmission(pickerView('gitlab')), 'gitlab');
    assert.equal(readIntegrationPickerSubmission({state: {values: {}}}), null);
    assert.equal(readIntegrationPickerSubmission(undefined), null);
});

void test('a picked integration leads straight to its own setup form', () => {
    const service = new IntegrationSetupService(registry([{
        id: 'gitlab',
        label: 'GitLab',
        capabilities: {pat: true},
    }]));
    const picked = readIntegrationPickerSubmission(pickerView('gitlab'));
    assert.ok(picked);

    const form = service.describeForm(picked as never);

    assert.equal(form.provider, 'gitlab');
    assert.deepEqual(
        form.fields.map((field) => field.path),
        ['connection.alias', 'baseUrl', 'credential.accessToken'],
    );
});
