import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';

const FALLBACK_PROVIDER_LABELS: Record<string, string | undefined> = {
    gitlab: 'GitLab',
    jira: 'Jira',
    confluence: 'Confluence',
    google: 'Google Calendar',
};

export function integrationProviderLabel(provider: IntegrationProvider, labels: Record<string, string | undefined> = {}): string {
    return labels[provider] ?? FALLBACK_PROVIDER_LABELS[provider] ?? provider;
}

export const ACTION_IDS = {
    approvalApprove: 'mcp_approval_approve',
    approvalDeny: 'mcp_approval_deny',
    approvalComment: 'mcp_approval_comment',
    approvalDetails: 'mcp_approval_details',
    editCustomPrompt: 'edit_custom_prompt',
    openSettings: 'open_settings',
    settingsDirection: 'settings_direction',
    settingsConnectLlm: 'settings_connect_llm',
    settingsDisconnectLlm: 'settings_disconnect_llm',
    settingsShareLlmApiKey: 'settings_share_llm_api_key',
    settingsUseTeamLlmQuota: 'settings_use_team_llm_quota',
    settingsDisconnectIntegration: 'settings_disconnect_integration',
    onboardingStart: 'onboarding_start',
    onboardingDirection: 'onboarding_direction',
    onboardingConnectLlm: 'onboarding_connect_llm',
    onboardingUseTeamQuota: 'onboarding_use_team_quota',
    onboardingShareLlmApiKey: 'onboarding_share_llm_api_key',
    onboardingNext: 'onboarding_next',
    llmApiKeyInput: 'llm_api_key_input',
    askUserChoice: 'ask_user_choice',
    askUserTextOpen: 'ask_user_text_open',
    integrationSetupOpen: 'integration_setup_open',
    integrationSetupChoose: 'integration_setup_choose',
    wfStatus: 'wf_status',
    wfCancel: 'wf_cancel',
    schedCreate: 'sched_create',
    schedPause: 'sched_pause',
    schedResume: 'sched_resume',
    schedDelete: 'sched_delete',
    schedNameInput: 'sched_name_input',
    schedWorkflowInput: 'sched_workflow_input',
    schedScopeSelect: 'sched_scope_select',
    schedCronInput: 'sched_cron_input',
    schedTimezoneInput: 'sched_timezone_input',
    schedInputsInput: 'sched_inputs_input',
    schedOutputSelect: 'sched_output_select',
    schedRealtimeReportInput: 'sched_realtime_report_input',
    wfReportDetails: 'wf_report_details',
    wfReportExportTrace: 'wf_report_export_trace',
    wfReportStepDetails: 'wf_report_step_details',
    wfReportStepInput: 'wf_report_step_input',
    wfReportSubworkflow: 'wf_report_subworkflow',
    wfReportAgentPrompt: 'wf_report_agent_prompt',
    wfReportApprovals: 'wf_report_approvals',
    wfAnswerQuestions: 'wf_answer_questions',
    wfDialogFinish: 'wf_dialog_finish',
    wfReportFeedback: 'wf_report_feedback',
} as const;

export const BLOCK_IDS = {
    llmApiKey: 'llm_api_key_block',
    schedName: 'sched_name_block',
    schedWorkflow: 'sched_workflow_block',
    schedScope: 'sched_scope_block',
    schedCron: 'sched_cron_block',
    schedTimezone: 'sched_timezone_block',
    schedInputs: 'sched_inputs_block',
    schedOutput: 'sched_output_block',
    schedRealtimeReport: 'sched_realtime_report_block',
} as const;

export const VIEW_CALLBACK_IDS = {
    approvalCommentSubmit: 'mcp_approval_comment_submit',
    approvalDetailsView: 'mcp_approval_details_view',
    customPromptSubmit: 'custom_prompt_submit',
    settings: 'settings_view',
    onboarding: 'onboarding_view',
    llmApiKeySubmit: 'llm_api_key_submit',
    askUserTextSubmit: 'ask_user_text_submit',
    schedSubmit: 'sched_submit',
    integrationSetupSubmit: 'integration_setup_submit',
    integrationPickerSubmit: 'integration_picker_submit',
    wfReportDetailsView: 'wf_report_details_view',
    wfQuestionsSubmit: 'wf_questions_submit',
} as const;
