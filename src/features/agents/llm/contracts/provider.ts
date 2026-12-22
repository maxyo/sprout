import type {RunMode} from '../../../../shared/contracts/app.types';
export type LlmProvider = 'claude' | 'codex';
export function normalizeProviderName(value: string | undefined | null): LlmProvider | null {
    const normalized = value?.trim().toLowerCase();
    if (normalized === 'codex' || normalized === 'openai') return 'codex';
    if (normalized === 'claude' || normalized === 'anthropic') return 'claude';
    return null;
}
export function isSupportedExecution(mode: RunMode, provider: LlmProvider): boolean {
    void provider;
    switch (mode) {
        case 'direct':
            return true;
        case 'agent':
            return true;
    }
}
