import {EventEmitter} from 'node:events';
import {Injectable, Logger, type OnModuleInit} from '@nestjs/common';
import {AppConfig} from '../../platform/config/app.config';
import {
    type AgentConfig,
} from './schemas/agent-config.schema';
import {loadBuiltInAgents, loadPackageAgents} from './built-in';
import {InstalledSproutPackageRegistry} from '../integrations/packages';
import {listLlmProfileNames, resolveLlmCandidates} from './llm-profiles';

@Injectable()
export class AgentConfigService implements OnModuleInit {
    private readonly logger = new Logger(AgentConfigService.name);
    private readonly agents = new Map<string, AgentConfig>();
    private readonly emitter = new EventEmitter();

    constructor(
        private readonly appConfig: AppConfig,
        private readonly packages: InstalledSproutPackageRegistry,
    ) {}

    onModuleInit(): void {
        this.reload();
    }

    reload(): void {
        const builtIn = loadBuiltInAgents(this.appConfig.builtInAgentsPath);
        const packageAgents = this.packages.getSnapshot().flatMap((installed) => (
            installed.metadata.agents === undefined
                ? []
                : loadPackageAgents(
                    installed.packageRoot,
                    installed.metadata.agents.directory,
                    installed.metadata.name,
                )
        ));

        const byName = new Map<string, AgentConfig>();
        for (const agent of [...builtIn, ...packageAgents]) {
            const existing = byName.get(agent.name);
            if (existing !== undefined) {
                throw new Error(`Duplicate global agent "${agent.name}".`);
            }
            byName.set(agent.name, agent);
        }

        this.agents.clear();
        for (const [name, agent] of byName) this.agents.set(name, agent);
        this.validateLlmSelections();
        this.logger.log(
            `Loaded ${builtIn.length} host agents and ${packageAgents.length} package agents`,
        );
        this.emitter.emit('reloaded');
    }

    byName(name: string): AgentConfig | undefined {
        return this.agents.get(name);
    }

    listAll(): AgentConfig[] {
        return Array.from(this.agents.values());
    }

    onReload(handler: () => void): () => void {
        this.emitter.on('reloaded', handler);
        return () => this.emitter.off('reloaded', handler);
    }

    private validateLlmSelections(): void {
        const available = listLlmProfileNames().join(', ');
        for (const agent of this.agents.values()) {
            if (resolveLlmCandidates(agent.llm)) continue;
            if (agent.llm === undefined) continue;
            if (!('profile' in agent.llm)) continue;
            throw new Error(
                `Agent "${agent.name}" references unknown LLM profile "${agent.llm.profile}". ` +
                `Available profiles: ${available}.`,
            );
        }
    }

}
