import type {RunScopeSource} from '../../../shared/contracts/app.types';
export type AgentExecutionMode = 'simple' | 'managed';

export type ConversationMessageRole = 'system' | 'assistant' | 'user';

export type ConversationMessageSource = {
  sourceType: string;
  sessionId: string;
  messageId: string;
  sessionNumber: number;
  messageNumber: number;
  observedAt?: string;
  channelId?: string;
  threadId?: string;
};

export type ConversationMessageAuthorIdentity = {
  platform: string;
  externalId: string;
  canonicalUserId?: string;
  displayName?: string;
  handle?: string;
  email?: string;
  timezone?: string;
};

export type ConversationMessage = {
  role: ConversationMessageRole;
  content: string;
  author?: string;
  createdAt?: string;
  source?: ConversationMessageSource;
  authorIdentity?: ConversationMessageAuthorIdentity;
};

export type ConversationAttachment = {
  id?: string;
  name?: string;
  contentType?: string;
  url?: string;
  text?: string;
};

export type ConversationAgentInput = {
  summary?: string | null;
  scopeId?: string;
  scopeSource?: RunScopeSource;
  sessionId?: string | null;
  directionId?: string | null;
  slackChannelId?: string;
  slackThreadTs?: string;
  slackUserId?: string;
  slackTeamId?: string;
  currentMessage?: ConversationMessage;
  /**
   * Every message that arrived since the previous turn, oldest first.
   *
   * A running LLM turn cannot absorb new input, so messages that land mid-turn are queued and
   * handed to the next one together. Callers that still pass a single `currentMessage` keep the
   * previous behaviour.
   */
  currentMessages?: ConversationMessage[];
  messages: ConversationMessage[];
  attachments?: ConversationAttachment[];
  metadata?: Record<string, unknown> | null;
  customPrompt?: string | null;
  directionPrompt?: string | null;
  responseLanguage?: string | null;
};
