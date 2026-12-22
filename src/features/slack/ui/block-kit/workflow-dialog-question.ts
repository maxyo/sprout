import {ACTION_IDS} from './ids';

const SECTION_TEXT_LIMIT = 2_900;
const MAX_SECTIONS = 8;

/**
 * A dialog question is an ordinary thread message: the person answers by
 * replying in the thread. The form stays available for long answers, and the
 * finish button ends the dialog with what was gathered so far.
 */
export function buildWorkflowDialogQuestionBlocks(message: string, workflowRunId: string): unknown[] {
    const sections = splitSectionText(message).map((text) => ({
        type: 'section',
        text: {type: 'mrkdwn', text},
    }));
    return [
        ...sections,
        {
            type: 'context',
            elements: [{type: 'mrkdwn', text: 'Ответьте сообщением в этом треде.'}],
        },
        {
            type: 'actions',
            elements: [
                {
                    type: 'button',
                    action_id: ACTION_IDS.wfAnswerQuestions,
                    text: {type: 'plain_text', text: 'Ответить формой'},
                    value: workflowRunId,
                },
                {
                    type: 'button',
                    action_id: ACTION_IDS.wfDialogFinish,
                    text: {type: 'plain_text', text: 'Хватит, строй план'},
                    value: workflowRunId,
                },
            ],
        },
    ];
}

function splitSectionText(message: string): string[] {
    const sections: string[] = [];
    let rest = message.trim();
    while (rest.length > 0 && sections.length < MAX_SECTIONS) {
        if (rest.length <= SECTION_TEXT_LIMIT) {
            sections.push(rest);
            break;
        }
        const window = rest.slice(0, SECTION_TEXT_LIMIT);
        const breakAt = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
        const cut = breakAt > SECTION_TEXT_LIMIT / 2 ? breakAt : SECTION_TEXT_LIMIT;
        sections.push(rest.slice(0, cut).trimEnd());
        rest = rest.slice(cut).trimStart();
        if (sections.length === MAX_SECTIONS && rest.length > 0) {
            sections[MAX_SECTIONS - 1] = `${sections[MAX_SECTIONS - 1]}…`;
        }
    }
    return sections.length === 0 ? [' '] : sections;
}
