import {ACTION_IDS, BLOCK_IDS, VIEW_CALLBACK_IDS} from './ids';

export function buildScheduleCreateModal(privateMetadata = ''): unknown {
    const personalOption = {text: {type: 'plain_text', text: 'Личное'}, value: 'personal'};
    const teamOption = {text: {type: 'plain_text', text: 'Командное'}, value: 'team'};
    const noneOutput = {text: {type: 'plain_text', text: 'Без сообщения'}, value: 'none'};
    const channelOutput = {text: {type: 'plain_text', text: 'Сообщение в текущий канал'}, value: 'channel'};
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.schedSubmit,
        private_metadata: privateMetadata,
        title: {type: 'plain_text', text: 'Новое расписание'},
        submit: {type: 'plain_text', text: 'Создать'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: [
            {
                type: 'input',
                block_id: BLOCK_IDS.schedName,
                optional: true,
                label: {type: 'plain_text', text: 'Название'},
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION_IDS.schedNameInput,
                    max_length: 80,
                    placeholder: {type: 'plain_text', text: 'например: daily-review'},
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedWorkflow,
                label: {type: 'plain_text', text: 'Workflow name'},
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION_IDS.schedWorkflowInput,
                    max_length: 80,
                    placeholder: {type: 'plain_text', text: 'например: release-notes'},
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedScope,
                label: {type: 'plain_text', text: 'Область'},
                element: {
                    type: 'static_select',
                    action_id: ACTION_IDS.schedScopeSelect,
                    initial_option: teamOption,
                    options: [teamOption, personalOption],
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedCron,
                label: {type: 'plain_text', text: 'Cron'},
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION_IDS.schedCronInput,
                    max_length: 120,
                    placeholder: {type: 'plain_text', text: '0 9 * * 1-5'},
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedTimezone,
                optional: true,
                label: {type: 'plain_text', text: 'Timezone'},
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION_IDS.schedTimezoneInput,
                    max_length: 80,
                    placeholder: {type: 'plain_text', text: 'Asia/Yekaterinburg'},
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedInputs,
                optional: true,
                label: {type: 'plain_text', text: 'Входные параметры JSON'},
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION_IDS.schedInputsInput,
                    multiline: true,
                    max_length: 3000,
                    placeholder: {type: 'plain_text', text: '{"taskId":"PROJ-123"}'},
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedOutput,
                label: {type: 'plain_text', text: 'Результат'},
                element: {
                    type: 'static_select',
                    action_id: ACTION_IDS.schedOutputSelect,
                    initial_option: channelOutput,
                    options: [channelOutput, noneOutput],
                },
            },
            {
                type: 'input',
                block_id: BLOCK_IDS.schedRealtimeReport,
                optional: true,
                label: {type: 'plain_text', text: 'Живой статус'},
                element: {
                    type: 'checkboxes',
                    action_id: ACTION_IDS.schedRealtimeReportInput,
                    options: [realtimeReportOption],
                },
            },
        ],
    };
}

const realtimeReportOption = {
    text: {type: 'plain_text', text: 'Обновляемое сообщение со статусом запуска'},
    value: 'enabled',
};
