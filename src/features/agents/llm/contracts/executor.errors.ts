export class StaleSessionError extends Error {
  readonly sessionId: string | null;
  constructor(message: string, sessionId: string | null = null) {
    super(message);
    this.name = 'StaleSessionError';
    this.sessionId = sessionId;
  }
}
export class RunAbortedError extends Error {
  readonly reason: unknown;
  constructor(message: string, reason?: unknown) {
    super(message);
    this.name = 'RunAbortedError';
    this.reason = reason;
  }
}
export class StructuredOutputRetryExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructuredOutputRetryExhaustedError';
  }
}
export function toRunAbortedError(
  signal: AbortSignal,
  fallbackMessage = 'LLM run aborted',
): RunAbortedError {
  const reason: unknown = signal.reason;
  if (reason instanceof RunAbortedError) {
    return reason;
  }
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return new RunAbortedError(reason.message, reason);
  }
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return new RunAbortedError(reason, reason);
  }
  return new RunAbortedError(fallbackMessage, reason);
}
export function throwIfAborted(
  signal: AbortSignal | undefined,
  fallbackMessage?: string,
): void {
  if (!signal?.aborted) {
    return;
  }
  throw toRunAbortedError(signal, fallbackMessage);
}
const STALE_SESSION_PATTERNS = [
  'no rollout found',
  'thread not found',
  'session not found',
  'resume failed',
];
export function isStaleSessionMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return STALE_SESSION_PATTERNS.some((pattern) => normalized.includes(pattern));
}
