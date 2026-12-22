import type {LongMemEvalQuestion} from './contracts';

export function normalizeBenchmarkDate(value: string): string | null {
    const match = /^(\d{4})\/(\d{2})\/(\d{2}) \([A-Za-z]{3}\) (\d{2}):(\d{2})$/u.exec(value);
    if (!match) return null;
    const [, year, month, day, hour, minute] = match;
    return `${year}-${month}-${day}T${hour}:${minute}:00Z`;
}

export function buildQuestionPrompt(question: LongMemEvalQuestion): string {
    return question.question;
}
