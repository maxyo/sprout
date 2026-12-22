import path from 'node:path';
import {readFileSync} from 'node:fs';
import {Logger} from '@nestjs/common';
import {parseRetryPolicy} from '../../shared/schemas/agent-response.schemas';
import type {RetryPolicyConfig, WorkerRuntimeConfig} from '../../shared/contracts/app.types';
import type {AppConfig} from './app.config';

const npmrcLogger = new Logger('WorkerRuntimeConfig');

function readNpmrcContent(npmrcPath: string): string {
    const trimmed = npmrcPath.trim();
    if (!trimmed) return '';
    const resolved = path.resolve(trimmed);
    try {
        return readFileSync(resolved, 'utf8');
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
            npmrcLogger.warn(`failed to read ${resolved}: ${(error as Error).message}`);
        }
        return '';
    }
}

export function getRetryPolicy(configService: AppConfig): RetryPolicyConfig {
    return parseRetryPolicy({
        maxAttempts: configService.llmRetryMaxAttempts,
        initialDelayMs: configService.llmRetryInitialDelayMs,
        maxDelayMs: configService.llmRetryMaxDelayMs,
        backoffMultiplier: configService.llmRetryBackoffMultiplier,
        jitterRatio: configService.llmRetryJitterRatio,
    });
}

function extractNpmRegistryHosts(npmrcContent: string): string[] {
    const hosts = new Set<string>();
    for (const line of npmrcContent.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
        const eq = trimmed.indexOf('=');
        if (eq < 0) continue;
        const key = trimmed.slice(0, eq).trim();
        if (key !== 'registry' && !key.endsWith(':registry')) continue;
        const value = trimmed.slice(eq + 1).trim();
        try {
            const {hostname} = new URL(value);
            if (hostname) hosts.add(hostname);
        } catch {
        }
    }
    return [...hosts];
}

function replacementForRegistryNeedle(needle: string, to: string): string {
    if (needle.endsWith('/') && !to.endsWith('/')) return `${to}/`;
    if (!needle.endsWith('/') && to.endsWith('/')) return to.slice(0, -1);
    return to;
}

function registryNeedleVariants(value: string): string[] {
    const variants = new Set<string>();
    const trimmed = value.trim();
    if (!trimmed) return [];
    variants.add(trimmed);
    for (const candidate of [...variants]) {
        variants.add(candidate.endsWith('/') ? candidate.slice(0, -1) : `${candidate}/`);
    }
    for (const candidate of [...variants]) {
        const match = /^(https?):\/\/([^/?#]+)(.*)$/.exec(candidate);
        if (!match) continue;
        const [, protocol, host, rest] = match;
        const defaultPort = protocol === 'https' ? '443' : '80';
        if (host.endsWith(`:${defaultPort}`)) {
            variants.add(`${protocol}://${host.slice(0, -(defaultPort.length + 1))}${rest}`);
        } else if (!/:\d+$/.test(host)) {
            variants.add(`${protocol}://${host}:${defaultPort}${rest}`);
        }
    }
    return [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
}

export function rewriteNpmRegistryReferences(content: string, from: string, to: string): string {
    const trimmedFrom = from.trim();
    const trimmedTo = to.trim();
    if (!trimmedFrom || !trimmedTo) return content;
    let rewritten = content;
    for (const needle of registryNeedleVariants(trimmedFrom)) {
        rewritten = rewritten.split(needle).join(replacementForRegistryNeedle(needle, trimmedTo));
    }
    return rewritten;
}

function resolveNoProxyHosts(configured: readonly string[], npmrcContent: string): string[] {
    const hosts = new Set<string>();
    for (const host of configured) {
        const trimmed = host.trim();
        if (trimmed) hosts.add(trimmed);
    }
    for (const host of extractNpmRegistryHosts(npmrcContent)) {
        hosts.add(host);
    }
    return [...hosts];
}

export function getWorkerRuntimeConfig(configService: AppConfig): WorkerRuntimeConfig {
    const npmRegistryRewriteFrom = configService.llmRuntimeNpmRegistryRewriteFrom;
    const npmRegistryRewriteTo = configService.llmRuntimeNpmRegistryRewriteTo;
    const npmrcContent = rewriteNpmRegistryReferences(
        readNpmrcContent(configService.llmRuntimeNpmrcPath),
        npmRegistryRewriteFrom,
        npmRegistryRewriteTo,
    );
    return {
        dockerImage: configService.llmRuntimeDockerImage,
        proxyUrl: configService.proxyUrl,
        sessionsDir: configService.llmRuntimeSessionsDir,
        mcpBridgeEnabled: configService.llmRuntimeMcpBridgeEnabled,
        mcpToolNames: configService.llmRuntimeMcpToolNames,
        noProxyHosts: resolveNoProxyHosts(configService.llmRuntimeNoProxyHosts, npmrcContent),
        mcpServers: configService.mcpServers,
        policy: configService.llmRuntimePolicy,
        codexApiBaseUrl: configService.codexApiBaseUrl,
        egressProviderEndpoints: configService.llmRuntimeEgressProviderEndpoints,
        egressMaxConnections: configService.llmRuntimeEgressMaxConnections,
    };
}
