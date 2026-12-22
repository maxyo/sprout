import {z} from 'zod';
import {isRecord} from './common';
import {
    WORKFLOW_DIALOG_MAX_TURNS,
    WorkflowDialogConfigSchema,
} from './dsl';
import {WorkflowValueInputSchemaDefinitions} from './workflow-loop-callee';

export const WORKFLOW_DIALOG_TURN_CONTRACT_ID = 'sprout://contracts/dialog-turn';
export const WORKFLOW_DIALOG_STATE_CONTRACT_ID = 'sprout://contracts/dialog-state';

/** Fixed step ids of the synthesized turn child; traces and explain output name them. */
export const WORKFLOW_DIALOG_STEP_IDS = Object.freeze({
    turn: 'turn',
    reply: 'reply',
    fold: 'fold',
});

/** A reply that ends the dialog instead of continuing it. */
export const WORKFLOW_DIALOG_FINISH_SENTINEL = '__finish__';

/** The question id of every dialog reply; the answer reads `response.reply`. */
export const WORKFLOW_DIALOG_REPLY_QUESTION_ID = 'reply';

const DIALOG_MESSAGE_MAX_LENGTH = 10_000;
const DIALOG_TEXT_MAX_LENGTH = 40_000;
const DIALOG_SUMMARY_MAX_LENGTH = 20_000;

export const WorkflowDialogTurnSchema = z.object({
    action: z.enum(['ask', 'finish']).describe(
        'ask posts message to the person and waits for their reply in the thread; '
        + 'finish ends the dialog without asking anything else.',
    ),
    message: z.string().min(1).max(DIALOG_MESSAGE_MAX_LENGTH).describe(
        'For ask: the next question, one or two short points at a time. '
        + 'For finish: a short closing note shown in the thread.',
    ),
    summary: z.string().max(DIALOG_SUMMARY_MAX_LENGTH).describe(
        'Everything settled so far, rewritten in full on every turn so the last one is self-contained.',
    ),
}).strict().describe('One dialog turn decided by the agent.');

export type WorkflowDialogTurn = z.infer<typeof WorkflowDialogTurnSchema>;

export const WorkflowDialogEndedBySchema = z.enum([
    'agent',
    'user_finish',
    'max_turns',
    'timeout',
]);

export const WorkflowDialogStateSchema = z.object({
    transcript: z.array(z.object({
        role: z.enum(['agent', 'user']).describe('Who wrote the entry.'),
        turn: z.number().int().min(1).max(WORKFLOW_DIALOG_MAX_TURNS).describe(
            'The 1-based turn the entry belongs to.',
        ),
        text: z.string().max(DIALOG_TEXT_MAX_LENGTH).describe('The message as posted.'),
    }).strict().describe('One message of the dialog.'))
        .max(WORKFLOW_DIALOG_MAX_TURNS * 2)
        .describe('Questions and replies in order.'),
    sessionRef: z.string().nullable().describe(
        'Session checkpoint of the latest turn; fork it to continue with the dialog context.',
    ),
    turns: z.number().int().min(0).max(WORKFLOW_DIALOG_MAX_TURNS).describe('Completed turns.'),
    finished: z.boolean().describe('True once the dialog has ended.'),
    endedBy: WorkflowDialogEndedBySchema.nullable().describe(
        'Why the dialog ended: agent, user_finish, max_turns or timeout; null while it continues.',
    ),
    summary: z.string().max(DIALOG_SUMMARY_MAX_LENGTH).nullable().describe(
        'The agent summary from the latest turn.',
    ),
}).strict().describe('Accumulated state of a dialog step.');

export type WorkflowDialogState = z.infer<typeof WorkflowDialogStateSchema>;

export class WorkflowDialogError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowDialogError';
    }
}

const PLAIN_STEP_ID = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function sessionReference(stepId: string): string {
    return PLAIN_STEP_ID.test(stepId)
        ? `\${steps.${stepId}.sessionRef}`
        : `\${steps[${JSON.stringify(stepId)}].sessionRef}`;
}

const FOLD_CODE = `const answer = inputs.reply === null ? undefined : inputs.reply.answers[0];
const response = answer === undefined ? null : answer.response;
const raw = response !== null && typeof response === "object" && !Array.isArray(response)
  ? response["${WORKFLOW_DIALOG_REPLY_QUESTION_ID}"]
  : null;
const text = typeof raw === "string" ? raw.trim() : null;
const asked = inputs.agentTurn.action === "ask" && !inputs.lastTurn;
const endedBy = inputs.agentTurn.action === "finish"
  ? "agent"
  : inputs.lastTurn
    ? "max_turns"
    : text === null
      ? "timeout"
      : text === "${WORKFLOW_DIALOG_FINISH_SENTINEL}"
        ? "user_finish"
        : null;
const reply = asked && endedBy === null ? text : null;
return {
  transcript: reply === null
    ? [...inputs.state.transcript, {role: "agent", turn: inputs.turnNumber, text: inputs.agentTurn.message}]
    : [
      ...inputs.state.transcript,
      {role: "agent", turn: inputs.turnNumber, text: inputs.agentTurn.message},
      {role: "user", turn: inputs.turnNumber, text: reply},
    ],
  sessionRef: inputs.sessionRef ?? inputs.state.sessionRef,
  turns: inputs.turnNumber,
  finished: endedBy !== null,
  endedBy: endedBy,
  summary: inputs.agentTurn.summary,
};`;

/**
 * Rewrites a `dialog` step into a `repeat` over a synthesized persisted child:
 *
 *   turn  - the dialog agent decides `ask` or `finish` (`dialog-turn`);
 *   reply - a reply-mode question set posts the question into the run's thread;
 *   fold  - folds the turn and the reply into the `dialog-state` accumulator.
 *
 * Each turn is an ordinary persisted child, so fencing, the action journal,
 * recovery, restart between turns and the run report need nothing new. The
 * agent session is threaded through `accumulator.sessionRef`: every turn forks
 * the previous one, the first turn forks `session.forkOf`/`from` or starts fresh.
 */
export function lowerWorkflowDialogStep(
    location: string,
    step: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const {dialog: authored, ...control} = step;
    const parsed = WorkflowDialogConfigSchema.safeParse(authored);
    if (!parsed.success) {
        const detail = parsed.error.issues
            .map((issue) => `${issue.path.join('.') || 'dialog'}: ${issue.message}`)
            .join('; ');
        throw new WorkflowDialogError(`dialog step at "${location}" is invalid: ${detail}`);
    }
    const dialog = parsed.data;
    const session = dialog.session;
    const disabled = session !== undefined && session.policy === 'disabled';
    const activeSession = session === undefined || session.policy === 'disabled' ? undefined : session;
    const binding = activeSession?.bindTo ?? dialog.idempotencyKey;
    const initialSource = activeSession?.forkOf !== undefined
        ? sessionReference(activeSession.forkOf)
        : activeSession?.from ?? null;
    const transfer: unknown = isRecord(authored) ? authored.with : undefined;
    const turnSession = disabled
        ? {policy: 'disabled'}
        : {
            policy: activeSession?.policy ?? 'prefer',
            strategy: 'fork',
            from: '${inputs.state.sessionRef}',
            bindTo: '${inputs.binding}',
        };
    return {
        ...control,
        repeat: {
            initial: {
                transcript: [],
                sessionRef: initialSource,
                turns: 0,
                finished: false,
                endedBy: null,
                summary: null,
            },
            until: '${accumulator.finished}',
            maxIterations: dialog.maxTurns,
            execution: 'persistedChild',
            synthesizedBy: 'dialog',
            ...(dialog.integrations === undefined ? {} : {integrations: dialog.integrations}),
            with: {
                state: '${accumulator}',
                context: transfer ?? null,
                turn: '${iteration}',
                maxTurns: dialog.maxTurns,
                binding,
            },
            workflow: {
                description: `Dialog turn with agent "${dialog.agent}".`,
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['state', 'context', 'turn', 'maxTurns', 'binding'],
                    properties: {
                        state: {$ref: WORKFLOW_DIALOG_STATE_CONTRACT_ID},
                        context: {$ref: '#/$defs/workflowValue'},
                        turn: {type: 'integer', minimum: 1, maximum: WORKFLOW_DIALOG_MAX_TURNS},
                        maxTurns: {type: 'integer', minimum: 1, maximum: WORKFLOW_DIALOG_MAX_TURNS},
                        binding: {$ref: '#/$defs/nonNullWorkflowValue'},
                    },
                    $defs: WorkflowValueInputSchemaDefinitions,
                },
                outputSchema: WORKFLOW_DIALOG_STATE_CONTRACT_ID,
                steps: {
                    [WORKFLOW_DIALOG_STEP_IDS.turn]: {
                        agent: dialog.agent,
                        outputSchema: WORKFLOW_DIALOG_TURN_CONTRACT_ID,
                        ...(dialog.llm === undefined ? {} : {llm: dialog.llm}),
                        ...(dialog.toolMode === undefined ? {} : {toolMode: dialog.toolMode}),
                        session: turnSession,
                        with: {
                            context: '${inputs.context}',
                            transcript: '${inputs.state.transcript}',
                            summary: '${inputs.state.summary}',
                            turn: '${inputs.turn}',
                            maxTurns: '${inputs.maxTurns}',
                            mustFinish: '${inputs.turn >= inputs.maxTurns}',
                        },
                    },
                    [WORKFLOW_DIALOG_STEP_IDS.reply]: {
                        when: `\${steps.${WORKFLOW_DIALOG_STEP_IDS.turn}.output.action === "ask"`
                            + ' && inputs.turn < inputs.maxTurns}',
                        questionSet: {
                            mode: 'reply',
                            idempotencyKey: {dialog: '${inputs.binding}', turn: '${inputs.turn}'},
                            policy: 'first',
                            timeoutMs: dialog.turnTimeoutMs,
                            onTimeout: dialog.onTimeout,
                            questions: `\${[{id: "${WORKFLOW_DIALOG_REPLY_QUESTION_ID}", `
                                + `prompt: steps.${WORKFLOW_DIALOG_STEP_IDS.turn}.output.message}]}`,
                        },
                    },
                    [WORKFLOW_DIALOG_STEP_IDS.fold]: {
                        report: 'internal',
                        code: FOLD_CODE,
                        outputSchema: WORKFLOW_DIALOG_STATE_CONTRACT_ID,
                        with: {
                            state: '${inputs.state}',
                            agentTurn: `\${steps.${WORKFLOW_DIALOG_STEP_IDS.turn}.output}`,
                            reply: `\${steps.${WORKFLOW_DIALOG_STEP_IDS.reply}.output}`,
                            sessionRef: `\${steps.${WORKFLOW_DIALOG_STEP_IDS.turn}.sessionRef}`,
                            turnNumber: '${inputs.turn}',
                            lastTurn: '${inputs.turn >= inputs.maxTurns}',
                        },
                    },
                },
                returns: `\${steps.${WORKFLOW_DIALOG_STEP_IDS.fold}.output}`,
            },
        },
    };
}
