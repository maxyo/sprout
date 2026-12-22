import {AppConfig} from '../../../src/platform/config/app.config';
import type {ChatContext} from '../../../src/features/channels/core/contracts/chat.types';
import type {SlackClientService} from '../../../src/features/slack/client/slack-client.service';
import {isRecord} from '../../../src/shared/utils/unknown.utils';

export type SentEphemeral = {
  channelId: string;
  userId: string;
  text: string;
  threadTs?: string;
  blocks?: unknown[];
};

export type SentReply = {
  channelId: string;
  text: string;
  threadTs?: string;
  blocks?: unknown[];
};

export type InteractionPromptClientDouble = {
  client: SlackClientService;
  ephemerals: SentEphemeral[];
  replies: SentReply[];
  updates: Array<{channelId: string; ts: string; text: string; blocks?: unknown[]}>;
  replacements: Array<{responseUrl: string; text: string; blocks?: unknown[]; threadTs?: string | null}>;
};

export function createSlackPrivatePromptsDouble(
  options: {ephemeralError?: Error} = {},
): InteractionPromptClientDouble {
  const ephemerals: SentEphemeral[] = [];
  const replies: SentReply[] = [];
  const updates: Array<{channelId: string; ts: string; text: string; blocks?: unknown[]}> = [];
  const replacements: Array<{responseUrl: string; text: string; blocks?: unknown[]; threadTs?: string | null}> = [];

  const client = {
    async postEphemeral(
      channelId: string,
      userId: string,
      text: string,
      threadTs?: string,
      blocks?: unknown[],
    ): Promise<void> {
      ephemerals.push({channelId, userId, text, threadTs, blocks});
      if (options.ephemeralError) throw options.ephemeralError;
    },
    async postReplyAndGetTs(
      channelId: string,
      text: string,
      threadTs?: string,
      blocks?: unknown[],
    ): Promise<string> {
      replies.push({channelId, text, threadTs, blocks});
      return `${channelId}.${replies.length}`;
    },
    async updateMessage(channelId: string, ts: string, text: string, blocks?: unknown[]): Promise<void> {
      updates.push({channelId, ts, text, blocks});
    },
    async replaceInteractionMessage(
      responseUrl: string,
      text: string,
      blocks?: unknown[],
      options?: {threadTs?: string | null},
    ): Promise<void> {
      replacements.push({responseUrl, text, blocks, threadTs: options?.threadTs});
    },
  } as unknown as SlackClientService;

  return {client, ephemerals, replies, updates, replacements};
}

export function createTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const config = new AppConfig();
  const values: Partial<AppConfig> = {
    mcpApprovalTimeoutMs: 30000,
    ...overrides,
  };
  const record = config as unknown as Record<string, unknown>;
  for (const [property, value] of Object.entries(values)) {
    Object.defineProperty(record, property, {
      configurable: true,
      enumerable: true,
      value,
      writable: false,
    });
  }
  return config;
}

export function chatCtx(userId: string, channelId: string, threadTs: string): ChatContext {
  return {
    channel: 'slack',
    channelId,
    threadId: threadTs,
    externalUserId: userId,
    userId,
    tenantId: null,
    isDirectMessage: false,
  };
}

export function dmCtx(userId: string, channelId: string): ChatContext {
  return {
    channel: 'slack',
    channelId,
    threadId: null,
    externalUserId: userId,
    userId,
    tenantId: null,
    isDirectMessage: true,
  };
}

export async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractStringActionValue(blocks: unknown[] | undefined): string {
  const value = findFirstActionValue(blocks);
  if (typeof value !== 'string') {
    throw new Error('Action value is not a string.');
  }
  return value;
}

export function extractJsonActionValue(blocks: unknown[] | undefined): {id: string; value: string} {
  const value = extractStringActionValue(blocks);
  const parsed = JSON.parse(value) as unknown;
  if (!isRecord(parsed)) {
    throw new Error('Action payload is malformed.');
  }
  if (typeof parsed.id !== 'string' || typeof parsed.value !== 'string') {
    throw new Error('Action payload is malformed.');
  }
  return {id: parsed.id, value: parsed.value};
}

export function collectBlockText(blocks: unknown[] | undefined): string {
  if (!Array.isArray(blocks)) {
    throw new Error('No blocks to read.');
  }
  const parts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (isRecord(block.text) && typeof block.text.text === 'string') {
      parts.push(block.text.text);
    }
  }
  return parts.join('\n');
}

function findFirstActionValue(blocks: unknown[] | undefined): unknown {
  if (!Array.isArray(blocks)) {
    throw new Error('No action value found.');
  }
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (isRecord(block.accessory) && typeof block.accessory.value === 'string') {
      return block.accessory.value;
    }
    const elements = block.elements;
    if (!Array.isArray(elements)) continue;
    for (const element of elements) {
      if (isRecord(element) && typeof element.value === 'string') return element.value;
      if (isRecord(element) && Array.isArray(element.options)) {
        for (const option of element.options) {
          if (isRecord(option) && typeof option.value === 'string') return option.value;
        }
      }
    }
  }
  throw new Error('No action value found.');
}
