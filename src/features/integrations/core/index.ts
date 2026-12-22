export {
    IntegrationConnectionResolutionRequestSchema,
    InternalIntegrationConnectionCandidateSchema,
    InternalIntegrationConnectionStateSchema,
    resolveIntegrationConnectionCandidates,
    type IntegrationConnectionResolution,
    type IntegrationConnectionResolutionRequest,
    type IntegrationConnectionResolver,
    type InternalIntegrationConnectionCandidate,
    type InternalIntegrationConnectionState,
    type ResolvedIntegrationConnection,
} from './integration-connection-resolution';
export {IntegrationRegistryService} from './integration-registry.service';
export {
    IntegrationSetupDialogService,
    type IntegrationSetupCompletion,
    type IntegrationSetupPrompt,
    type IntegrationSetupStep,
} from './integration-setup-dialog.service';
export {
    ACCESS_TOKEN_FIELD,
    PASSWORD_FIELD,
    USERNAME_FIELD,
    IntegrationSetupError,
    IntegrationSetupService,
    type IntegrationSetupForm,
    type IntegrationSetupCredentialInput,
    type IntegrationSetupSubmission,
    type IntegrationSetupTarget,
} from './integration-setup.service';
export {
    assembleIntegrationConfig,
    deriveIntegrationConfigFields,
    IntegrationConfigFormError,
    type IntegrationConfigField,
    type IntegrationConfigFieldType,
} from './integration-config-form';
export {
    DeclaredIntegrationConnectionsService,
} from './declared-integration-connections.service';
export {
    declaredConnectionRef,
    isDeclaredConnectionRef,
    parseDeclaredIntegrationConnections,
    DeclaredIntegrationConnectionSchema,
    DeclaredIntegrationConnectionsSchema,
    type DeclaredIntegrationConnection,
} from './declared-integration-connections.schema';
export {IntegrationsCoreModule} from './integrations-core.module';
export {
    type IntegrationConnector,
    type IntegrationConnectorConfig,
    type IntegrationOAuthRuntimeConfig,
    type IntegrationProviderRegistration,
    type IntegrationSavedCredential,
    type IntegrationSavedTokenCredential,
    type IntegrationSavedUsernamePasswordCredential,
    type IntegrationUsernamePasswordInput,
    type IntegrationStartAuthResult,
    type IntegrationTokenSet,
} from './integration-provider.types';
