import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MetadataScanner, type DiscoveryService} from '@nestjs/core';
import type {InstanceWrapper} from '@nestjs/core/injector/instance-wrapper';
import type {z} from 'zod';
import type {ApplicationStatusService} from '../../../src/features/diagnostics/application-status.service';
import {DiagnosticsToolGroup} from '../../../src/features/diagnostics/diagnostics-tools.group';
import {ApplicationStatusSchema} from '../../../src/features/diagnostics/diagnostics.types';
import type {TeamModulePolicyService} from '../../../src/features/modules';
import {
    ApplicationLogQueryResultSchema,
    ApplicationLogQuerySchema,
} from '../../../src/platform/observability/application-log.contracts';
import type {ApplicationLogReader} from '../../../src/platform/observability/application-log-reader';
import type {LocalMetricsRegistryService} from '../../../src/platform/metrics/local-metrics-registry.service';
import {
    LocalMetricsSnapshotInputSchema,
    LocalMetricsSnapshotSchema,
} from '../../../src/platform/metrics/local-metrics.types';
import type {RuntimeResourcesService} from '../../../src/platform/diagnostics/runtime-resources.service';
import {RuntimeResourcesSnapshotSchema} from '../../../src/platform/diagnostics/runtime-resources.types';
import {TOOL_METADATA_KEY} from '../../../src/features/mcp/tools/tool-group';
import {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';

type DiagnosticToolMetadata = {
    name: string;
    input: z.ZodType;
    output: z.ZodType;
    effect: 'read' | 'mutation';
    idempotent: boolean;
    surfaces: readonly ('agent' | 'workflow')[];
    approvalFloor?: 'none' | 'normal' | 'critical';
    visibility?: {
        requiresUserContext?: boolean;
        allowedAgents?: readonly string[];
    };
};

const DIAGNOSTIC_TOOLS = [
    ['getApplicationStatus', 'get_application_status', ApplicationStatusSchema],
    ['getApplicationLogs', 'get_application_logs', ApplicationLogQueryResultSchema],
    ['getRuntimeResources', 'get_runtime_resources', RuntimeResourcesSnapshotSchema],
    ['getApplicationMetrics', 'get_application_metrics', LocalMetricsSnapshotSchema],
] as const;

void test('diagnostic tools expose canonical agent-only read metadata', () => {
    for (const [methodName, expectedName, expectedOutput] of DIAGNOSTIC_TOOLS) {
        const metadata = toolMetadata(methodName);
        assert.equal(metadata.name, expectedName);
        assert.equal(metadata.output, expectedOutput);
        assert.equal(metadata.effect, 'read');
        assert.equal(metadata.idempotent, true);
        assert.deepEqual(metadata.surfaces, ['agent']);
        assert.equal(metadata.approvalFloor, undefined);
        assert.equal(metadata.visibility?.requiresUserContext, true);
        assert.deepEqual(metadata.visibility?.allowedAgents, ['diagnostics-master']);
    }
    assert.equal(toolMetadata('getApplicationLogs').input, ApplicationLogQuerySchema);
    assert.equal(toolMetadata('getApplicationMetrics').input, LocalMetricsSnapshotInputSchema);
});

void test('ToolRegistry discovers every diagnostics-master tool', async () => {
    const group = new DiagnosticsToolGroup(
        {} as unknown as ApplicationStatusService,
        {} as unknown as ApplicationLogReader,
        {} as unknown as RuntimeResourcesService,
        {} as unknown as LocalMetricsRegistryService,
    );
    const wrappers = [{instance: group}] as unknown as InstanceWrapper[];
    const discovery = {getProviders: () => wrappers} as unknown as DiscoveryService;
    const registry = new ToolRegistryService(
        discovery,
        new MetadataScanner(),
        {register: () => undefined} as unknown as TeamModulePolicyService,
    );

    await registry.onModuleInit();

    assert.deepEqual(registry.listAllNames(), [
        'get_application_logs',
        'get_application_metrics',
        'get_application_status',
        'get_runtime_resources',
    ]);
    for (const [, name, output] of DIAGNOSTIC_TOOLS) {
        const tool = registry.byName(name);
        assert.equal(tool?.output, output);
        assert.equal(tool?.effect, 'read');
        assert.equal(tool?.idempotent, true);
        assert.deepEqual(tool?.surfaces, ['agent']);
    }
});

void test('diagnostic tool schemas reject paths, PromQL, unknown fields, and unbounded limits', () => {
    const statusInput = toolMetadata('getApplicationStatus').input;
    const logsInput = toolMetadata('getApplicationLogs').input;
    const metricsInput = toolMetadata('getApplicationMetrics').input;

    assert.throws(() => statusInput.parse({verbose: true}));
    assert.throws(() => logsInput.parse({path: '/var/log/application.log'}));
    assert.throws(() => logsInput.parse({limit: 501}));
    assert.deepEqual(logsInput.parse({levels: ['error'], contains: 'timeout'}), {
        levels: ['error'],
        contains: 'timeout',
        limit: 200,
    });
    assert.throws(() => metricsInput.parse({promql: 'sum(rate(http_requests_total[5m]))'}));
    assert.throws(() => metricsInput.parse({sampleLimit: 501}));
});

void test('diagnostic tool group validates service output before returning it', async () => {
    const group = new DiagnosticsToolGroup(
        {
            snapshot: async () => ({status: 'unexpected'}),
        } as unknown as ApplicationStatusService,
        {
            read: async () => ({entries: 'not-an-array'}),
        } as unknown as ApplicationLogReader,
        {
            snapshot: async () => ({scope: 'physical_host'}),
        } as unknown as RuntimeResourcesService,
        {
            snapshot: async () => ({metrics: 'not-an-array'}),
        } as unknown as LocalMetricsRegistryService,
    );

    await assert.rejects(group.getApplicationStatus());
    await assert.rejects(group.getApplicationLogs({}));
    await assert.rejects(group.getRuntimeResources());
    await assert.rejects(group.getApplicationMetrics({}));
});

function toolMetadata(methodName: string): DiagnosticToolMetadata {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        DiagnosticsToolGroup.prototype,
        methodName,
    ) as DiagnosticToolMetadata | undefined;
    assert.ok(metadata, `missing @Tool metadata for ${methodName}`);
    return metadata;
}
