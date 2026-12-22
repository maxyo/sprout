import {HttpsProxyAgent} from 'https-proxy-agent';
import type {Agent} from 'node:http';
import {ProxyAgent, type Dispatcher} from 'undici';

export function createHttpProxyAgent(proxyUrl: string | null | undefined): Agent | undefined {
    const trimmed = proxyUrl?.trim();
    if (!trimmed) return undefined;
    return new HttpsProxyAgent(trimmed) as Agent;
}

export function createProxyDispatcher(proxyUrl: string | null | undefined): Dispatcher | undefined {
    const trimmed = proxyUrl?.trim();
    if (!trimmed) return undefined;
    return new ProxyAgent(trimmed);
}

export function proxyRequestConfig(
    agent: Agent | undefined,
    timeoutMs?: number,
): {baseRequestConfig?: {timeout?: number; httpAgent?: Agent; httpsAgent?: Agent; proxy?: false}} {
    if (!agent && timeoutMs === undefined) return {};
    const baseRequestConfig: {timeout?: number; httpAgent?: Agent; httpsAgent?: Agent; proxy?: false} = {};
    if (timeoutMs !== undefined) baseRequestConfig.timeout = timeoutMs;
    if (agent) {
        baseRequestConfig.httpAgent = agent;
        baseRequestConfig.httpsAgent = agent;
        baseRequestConfig.proxy = false;
    }
    return {baseRequestConfig};
}
