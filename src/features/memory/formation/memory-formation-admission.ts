/**
 * The deterministic gate in front of the memory curator.
 *
 * `memory.formation.mode: auto` publishes without an approval step, so this
 * filter is one of the three things standing between a noisy channel and a
 * polluted graph — the other two being the rule that automatic formation may
 * never overwrite what a person wrote, and retention's quarantine of automatic
 * entries nothing ever recalled.
 *
 * Everything here is pure and cheap on purpose: it runs before a model is
 * called, so its cost is the reason it can run on every completed turn.
 */

export const MEMORY_FORMATION_ADMISSION_REASONS = [
    'empty_turn',
    'trivial_acknowledgement',
] as const;

export type MemoryFormationAdmissionReason =
    typeof MEMORY_FORMATION_ADMISSION_REASONS[number];

type AdmissionDecision<Reason extends MemoryFormationAdmissionReason> =
    | Readonly<{admitted: true}>
    | Readonly<{admitted: false; reason: Reason}>;

export type MemoryFormationAdmissionDecision = AdmissionDecision<
    MemoryFormationAdmissionReason
>;

export type MemoryFormationAdmissionInput = Readonly<{
    userText: string;
    outputText: string;
}>;

/**
 * Turns that carry no fact however they are worded.
 *
 * Matched against each normalized authored side of the turn, never as a
 * substring: "спасибо" alone is an acknowledgement, "спасибо, и запомни что я
 * работаю в UTC+3" is not. A completed turn is trivial only when every non-empty
 * side is trivial; a short user acknowledgement must not hide durable content
 * in the assistant response. Both languages are listed because the channels
 * are mixed even inside one team.
 */
const TRIVIAL_ACKNOWLEDGEMENTS: ReadonlySet<string> = new Set([
    'ага',
    'ясно',
    'все',
    'всё',
    'здорово',
    'здравствуй',
    'здравствуйте',
    'класс',
    'круто',
    'ладно',
    'ок',
    'окей',
    'отлично',
    'пока',
    'понял',
    'поняла',
    'понятно',
    'пожалуйста',
    'привет',
    'принято',
    'сенкс',
    'спасибо',
    'спс',
    'супер',
    'угу',
    'хорошо',
    'ага спасибо',
    'да спасибо',
    'ок спасибо',
    'спасибо большое',
    'все понятно',
    'всё понятно',
    'bye',
    'cool',
    'good',
    'great',
    'hello',
    'hi',
    'k',
    'nice',
    'ok',
    'okay',
    'perfect',
    'thanks',
    'thank you',
    'you are welcome',
    'you re welcome',
    'thanks a lot',
    'thx',
    'ty',
    'got it',
    'makes sense',
    'no problem',
    'you too',
]);

/**
 * Fold a turn to the form the acknowledgement table is written in.
 *
 * NFKC first, because a channel client will happily send full-width or
 * decomposed text; then case, then every non-letter and non-digit collapsed to
 * a single space. Emoji and punctuation vanish, which is what makes "ок!!! 👍"
 * and "ОК" the same turn.
 */
export function normalizeTurnText(text: string): string {
    return text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

export function isTrivialAcknowledgement(text: string): boolean {
    const normalized = normalizeTurnText(text);
    if (normalized.length === 0) return true;
    return TRIVIAL_ACKNOWLEDGEMENTS.has(normalized);
}

/**
 * Decides whether one completed turn is worth a curator call.
 *
 * There is deliberately no length floor or per-user/team quota here. Every
 * eligible non-empty, non-acknowledgement turn is durably queued; capacity is
 * controlled by worker leases and retry backoff rather than lossy admission.
 */
export function evaluateMemoryFormationAdmission(
    input: MemoryFormationAdmissionInput,
): MemoryFormationAdmissionDecision {
    const userText = input.userText.trim();
    const output = input.outputText.trim();
    if (userText.length === 0 && output.length === 0) {
        return {admitted: false, reason: 'empty_turn'};
    }
    const authoredTexts = [userText, output].filter((text) => text.length > 0);
    if (authoredTexts.every(isTrivialAcknowledgement)) {
        return {admitted: false, reason: 'trivial_acknowledgement'};
    }
    return {admitted: true};
}
