import type {FormValues} from '../contracts/chat.types';
import {truncateSummary} from '../approval-params-summary.util';

export const INTERACTION_SUMMARY_MAX_CHARS = 300;

export function summarizeUserAnswer(answer: {value: string; label?: string}, maxChars = INTERACTION_SUMMARY_MAX_CHARS): string {
    return truncateSummary(answer.label?.trim() || answer.value, maxChars);
}

export function summarizeFormValues(values: FormValues, maxChars = INTERACTION_SUMMARY_MAX_CHARS): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(values)) {
        if (value === null) continue;
        const rendered = Array.isArray(value) ? value.join(', ') : value;
        parts.push(`${key}: ${rendered}`);
    }
    return truncateSummary(parts.join('; '), maxChars);
}
