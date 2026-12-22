import type {ZodType} from 'zod';
import type {
    IntegrationAuthType,
    IntegrationPatHints,
    IntegrationUsernamePasswordHints,
    IntegrationProviderId,
    IntegrationProviderMetadata,
    IntegrationConnectionPackageBinding,
    SproutIntegrationSetupPreparation,
} from '@sprout/sdk';

export type IntegrationTokenSet = {
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    scope: string | null;
    accountId: string | null;
};

export type IntegrationStartAuthResult = {
    provider: IntegrationProviderId;
    authUrl: string;
    state: string;
};

export type IntegrationOAuthRuntimeConfig = {
    provider: IntegrationProviderId;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    authorizeUrl: string;
    tokenUrl: string;
    scopes: string[];
    tokenAuth: 'body' | 'basic';
    authorizationParams?: Record<string, string>;
    accountInfoUrl?: string;
    accountIdField?: string;
    useProxy?: boolean;
};

export type IntegrationSavedTokenCredential = {
    authType: Exclude<IntegrationAuthType, 'username_password'>;
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    scopes: string | null;
    accountId: string | null;
};

export type IntegrationSavedUsernamePasswordCredential = {
    authType: 'username_password';
    username: string;
    password: string;
};

export type IntegrationSavedCredential =
    | IntegrationSavedTokenCredential
    | IntegrationSavedUsernamePasswordCredential;

export type IntegrationUsernamePasswordInput = Readonly<{
    username: string;
    password: string;
}>;

// The integration config belongs to the connection, and connecting happens before
// any connection exists, so every connector call carries the config it should act
// on instead of reading a process-wide one.
export type IntegrationConnectorConfig = Readonly<Record<string, unknown>>;

export type IntegrationConnector = {
    getSetupBootstrapConfigPaths?: () => readonly string[];
    prepareSetup?: (
        config: IntegrationConnectorConfig,
    ) => Promise<SproutIntegrationSetupPreparation>;
    getOAuthConfig?: (
        redirectUri: string,
        config: IntegrationConnectorConfig,
    ) => IntegrationOAuthRuntimeConfig | null;
    isPatAvailable?: (config: IntegrationConnectorConfig) => boolean;
    getPatHints?: (config: IntegrationConnectorConfig) => IntegrationPatHints;
    validatePat?: (
        input: string,
        config: IntegrationConnectorConfig,
    ) => Promise<IntegrationSavedTokenCredential>;
    isUsernamePasswordAvailable?: (config: IntegrationConnectorConfig) => boolean;
    getUsernamePasswordHints?: (
        config: IntegrationConnectorConfig,
    ) => IntegrationUsernamePasswordHints;
    validateUsernamePassword?: (
        input: IntegrationUsernamePasswordInput,
        config: IntegrationConnectorConfig,
    ) => Promise<IntegrationSavedUsernamePasswordCredential>;
};

export type IntegrationProviderRegistration = IntegrationProviderMetadata & {
    connector: IntegrationConnector;
    packageBinding?: IntegrationConnectionPackageBinding;
    // The setup form is derived from the integration's own config schema, so the
    // registry has to carry it rather than only the connector.
    configSchema?: ZodType;
    configSecretFields?: readonly string[];
};
