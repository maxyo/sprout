import {Injectable} from '@nestjs/common';
import {
    PackageIntegration,
    type SproutIntegrationConnector,
    type SproutIntegrationConnectorContext,
} from '@sprout/sdk/package';
import {
    type GoogleCalendarConfig,
    GoogleCalendarConfigSchema,
    type GoogleCredential,
    GoogleCredentialSchema,
} from '../../contracts/google-integration-contracts';

const GOOGLE_INTEGRATION_IDS = ['google'] as const;

@PackageIntegration({
    id: GOOGLE_INTEGRATION_IDS[0],
    label: 'Google Calendar',
    order: 40,
    capabilities: {oauth: true},
    config: GoogleCalendarConfigSchema,
    credential: GoogleCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: ['clientSecret'],
    credentialSecretFields: ['accessToken', 'refreshToken'],
})
@Injectable()
export class GoogleIntegrationProvider implements SproutIntegrationConnector<
    GoogleCalendarConfig,
    GoogleCredential
> {
    public getOAuthConfig(
        redirectUri: string,
        context: SproutIntegrationConnectorContext,
    ) {
        const config = GoogleCalendarConfigSchema.parse(context.integration.config);
        return {
            provider: 'google',
            clientId: config.clientId,
            clientSecret: config.clientSecret,
            redirectUri,
            authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
            tokenUrl: 'https://oauth2.googleapis.com/token',
            scopes: [...new Set([...config.scopes, 'openid', 'email'])],
            tokenAuth: 'body' as const,
            authorizationParams: {
                access_type: 'offline',
                prompt: 'consent',
            },
            accountInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
            accountIdField: 'email',
            useProxy: true,
        };
    }
}

export {GOOGLE_INTEGRATION_IDS};
