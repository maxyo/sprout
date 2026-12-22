import 'reflect-metadata';
import {Injectable, Logger, Optional, type OnModuleInit} from '@nestjs/common';
import {DiscoveryService, MetadataScanner} from '@nestjs/core';
import type {McpToolContext, McpToolDefinition} from '../contracts/mcp-tool.types';
import {
    canonicalToolIntegrationIds,
    TOOL_METADATA_KEY,
    ToolGroup,
    type ToolMetadata,
} from './tool-group';
import {ExternalMcpRegistryService} from '../external/external-mcp-registry.service';
import {ModuleAuditService, TeamModulePolicyService} from '../../modules';
import type {PackageRuntimeBinding} from '../../workflows/catalog/package-module-loader';
import {
    assertToolWorkflowVisibility,
    toolSupportsSurface,
} from './tool-surfaces';

export type PackageToolDelegate = {
    toolNames(): readonly string[];
    activeToolBinding(name: string): PackageRuntimeBinding | undefined;
    toolDefinition(binding: PackageRuntimeBinding): McpToolDefinition;
};

@Injectable()
export class ToolRegistryService implements OnModuleInit {
    private readonly logger = new Logger(ToolRegistryService.name);
    private readonly tools = new Map<string, McpToolDefinition>();
    private packageDelegate: PackageToolDelegate | null = null;

    constructor(
        private readonly discovery: DiscoveryService,
        private readonly metadataScanner: MetadataScanner,
        private readonly modules: TeamModulePolicyService,
        @Optional() private readonly externalMcp?: ExternalMcpRegistryService,
        @Optional() private readonly audit?: ModuleAuditService,
    ) {}

    async onModuleInit(): Promise<void> {
        const wrappers = this.discovery.getProviders({metadataKey: ToolGroup.KEY});
        let groupCount = 0;
        let methodToolCount = 0;
        for (const wrapper of wrappers) {
            const instance = wrapper.instance as Record<string, unknown> | null;
            if (instance === null || typeof instance !== 'object') continue;
            groupCount++;
            methodToolCount += this.collectMethodTools(instance);
        }
        const externalToolCount = await this.registerExternalTools();
        this.logger.log(
            `ToolRegistry: ${this.tools.size} tools from ${groupCount} groups `
            + `(${methodToolCount} @Tool methods, ${externalToolCount} external MCP tools)`,
        );
        this.assertNoPackageCollisions();
    }

    setPackageDelegate(delegate: PackageToolDelegate): void {
        if (this.packageDelegate !== null && this.packageDelegate !== delegate) {
            throw new Error('Package tool delegate is already registered.');
        }
        this.packageDelegate = delegate;
        this.assertNoPackageCollisions();
    }

    assertPackageNamesAvailable(names: readonly string[]): void {
        const duplicate = names.find((name) => this.tools.has(name));
        if (duplicate !== undefined) {
            throw new Error(
                `Duplicate MCP tool name "${duplicate}" across host and package runtime.`,
            );
        }
    }

    byName(
        name: string,
        packageBinding?: PackageRuntimeBinding,
    ): McpToolDefinition | undefined {
        const exactPackageBinding = packageBinding
            ?? (this.tools.has(name)
                ? undefined
                : this.packageDelegate?.activeToolBinding(name));
        if (exactPackageBinding !== undefined) {
            if (
                exactPackageBinding.kind !== 'tool'
                || exactPackageBinding.id !== name
                || this.packageDelegate === null
            ) {
                return undefined;
            }
            return this.packageDelegate.toolDefinition(exactPackageBinding);
        }
        return this.tools.get(name);
    }

    activePackageBinding(name: string): PackageRuntimeBinding | undefined {
        return this.packageDelegate?.activeToolBinding(name);
    }

    byNames(names: readonly string[]): McpToolDefinition[] {
        const duplicate = names.find((name, index) => names.indexOf(name) !== index);
        if (duplicate !== undefined) {
            throw new Error(`Configured agent tool "${duplicate}" is declared more than once.`);
        }
        const out: McpToolDefinition[] = [];
        for (const name of names) {
            const tool = this.byName(name);
            if (!tool) {
                throw new Error(`Configured agent tool "${name}" is not registered.`);
            }
            if (!toolSupportsSurface(tool, 'agent')) {
                throw new Error(
                    `Configured agent tool "${name}" is not available on the agent surface.`,
                );
            }
            out.push(tool);
        }
        return out;
    }

    listAllNames(): string[] {
        return [...new Set([
            ...this.tools.keys(),
            ...(this.packageDelegate?.toolNames() ?? []),
        ])].sort();
    }

    private collectMethodTools(instance: Record<string, unknown>): number {
        const proto: object | null = Object.getPrototypeOf(instance) as object | null;
        if (proto === null) return 0;
        let added = 0;
        const methods = this.metadataScanner.getAllMethodNames(proto);
        for (const methodName of methods) {
            const meta = Reflect.getMetadata(TOOL_METADATA_KEY, proto, methodName) as ToolMetadata | undefined;
            if (!meta) continue;
            const inputSchema = meta.input;
            if (inputSchema === undefined) {
                throw new Error(`Host tool "${meta.name}" requires an inline input schema.`);
            }
            const outputSchema = meta.output;
            if (outputSchema === undefined) {
                throw new Error(`Host tool "${meta.name}" requires an inline output schema.`);
            }
            if (meta.effect === undefined) {
                throw new Error(`Host tool "${meta.name}" requires an explicit effect.`);
            }
            if (meta.idempotent === undefined) {
                throw new Error(`Host tool "${meta.name}" requires explicit idempotency.`);
            }
            if (meta.surfaces === undefined || meta.surfaces.length === 0) {
                throw new Error(`Host tool "${meta.name}" requires at least one explicit surface.`);
            }
            if (meta.resolveApproval !== undefined) {
                throw new Error(`Host tool "${meta.name}" cannot use package resolveApproval; use approval.`);
            }
            if (meta.effect === 'mutation' && meta.approvalFloor === undefined) {
                throw new Error(
                    `Mutating host tool "${meta.name}" requires an explicit approval floor.`,
                );
            }
            if (meta.effect === 'read' && meta.approvalFloor !== undefined) {
                throw new Error(
                    `Read-only host tool "${meta.name}" cannot declare an approval floor.`,
                );
            }
            const rawMethod = instance[methodName];
            if (typeof rawMethod !== 'function') continue;
            const bound = (rawMethod as (...args: unknown[]) => unknown).bind(instance) as
                (input: unknown, ctx: McpToolContext) => Promise<unknown>;
            const handler = async (input: unknown, ctx: McpToolContext): Promise<unknown> => {
                const parsed = inputSchema.parse(input);
                const output = await bound(parsed, ctx);
                return outputSchema.parse(output);
            };
            const readOnlyHint = meta.effect === 'read';
            if (
                meta.annotations?.readOnlyHint !== undefined
                && meta.annotations.readOnlyHint !== readOnlyHint
            ) {
                throw new Error(
                    `Host tool "${meta.name}" effect contradicts annotations.readOnlyHint.`,
                );
            }
            const tool: McpToolDefinition = {
                name: meta.name,
                description: meta.description,
                parameters: inputSchema,
                ...(meta.inputContractId === undefined
                    ? {}
                    : {inputContractId: meta.inputContractId}),
                output: outputSchema,
                ...(meta.outputContractId === undefined
                    ? {}
                    : {outputContractId: meta.outputContractId}),
                requiredIntegration: meta.requiredIntegration,
                requiredIntegrations: meta.integrationIds,
                effect: meta.effect,
                idempotent: meta.idempotent,
                ...(meta.approvalFloor === undefined
                    ? {}
                    : {approvalFloor: meta.approvalFloor}),
                surfaces: [...meta.surfaces],
                approval: meta.approval === 'none' ? undefined : meta.approval,
                visibility: meta.visibility,
                redaction: meta.redaction,
                annotations: {...meta.annotations, readOnlyHint},
                handler,
            };
            if (this.register(tool)) added++;
        }
        return added;
    }

    async registerExternalTools(): Promise<number> {
        if (!this.externalMcp) return 0;
        const tools = await this.externalMcp.discoverTools();
        let added = 0;
        for (const tool of tools) {
            if (this.register(tool)) {
                added++;
            }
        }
        return added;
    }

    private register(tool: McpToolDefinition): boolean {
        assertToolWorkflowVisibility(tool.visibility, undefined, tool.name);
        if (this.tools.has(tool.name)) {
            this.audit?.record({
                action: 'error',
                moduleId: tool.module?.moduleId ?? 'mcp-tools',
                kind: 'tool',
                capability: tool.name,
                status: 'error',
                message: `Duplicate MCP tool name "${tool.name}".`,
            });
            throw new Error(`Duplicate MCP tool name "${tool.name}".`);
        }
        const moduleRef = tool.module ?? {moduleId: 'mcp-tools', kind: 'tool' as const, capability: tool.name};
        const requiredIntegrations = canonicalToolIntegrationIds(tool);
        const registered: McpToolDefinition = {
            ...tool,
            requiredIntegration: requiredIntegrations?.length === 1
                ? requiredIntegrations[0]
                : undefined,
            requiredIntegrations,
            module: moduleRef,
        };
        this.tools.set(tool.name, registered);
        this.modules.register({
            moduleId: moduleRef.moduleId,
            kind: moduleRef.kind,
            capability: moduleRef.capability,
        });
        this.audit?.record({
            action: 'registration',
            moduleId: moduleRef.moduleId,
            kind: moduleRef.kind,
            capability: moduleRef.capability,
            status: 'ok',
            details: {toolName: tool.name},
        });
        return true;
    }

    private assertNoPackageCollisions(): void {
        const duplicate = this.packageDelegate?.toolNames()
            .find((name) => this.tools.has(name));
        if (duplicate !== undefined) {
            throw new Error(
                `Duplicate MCP tool name "${duplicate}" across host and package runtime.`,
            );
        }
    }
}
