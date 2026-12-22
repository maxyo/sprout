import {Injectable} from '@nestjs/common';
import {IntegrationProviderIdSchema, type IntegrationProviderId} from '@sprout/sdk';
import {
    type IntegrationConnector,
    type IntegrationProviderRegistration,
} from './integration-provider.types';

type IntegrationRegistrySnapshot = Readonly<{
    activationDigest: string;
    providers: readonly IntegrationProviderRegistration[];
    providersById: ReadonlyMap<IntegrationProviderId, IntegrationProviderRegistration>;
}>;

@Injectable()
export class IntegrationRegistryService {
    private snapshot: IntegrationRegistrySnapshot = emptySnapshot();

    activate(
        activationDigest: string,
        registrations: readonly IntegrationProviderRegistration[],
    ): void {
        const digest = activationDigest.trim();
        if (digest.length === 0) {
            throw new Error('Integration registry activation digest must not be empty.');
        }
        if (this.snapshot.activationDigest === digest) {
            return;
        }

        const providersById = new Map<IntegrationProviderId, IntegrationProviderRegistration>();
        for (const registration of registrations) {
            const id = IntegrationProviderIdSchema.parse(registration.id);
            if (providersById.has(id)) {
                throw new Error(`Duplicate integration provider id "${id}".`);
            }
            providersById.set(id, freezeRegistration(registration));
        }
        const providers = Object.freeze(
            [...providersById.values()].sort(compareRegistrations),
        );
        this.snapshot = Object.freeze({
            activationDigest: digest,
            providers,
            providersById,
        });
    }

    listProviders(): readonly IntegrationProviderRegistration[] {
        return this.snapshot.providers;
    }

    listProviderIds(): IntegrationProviderId[] {
        return this.listProviders().map((provider) => provider.id);
    }

    get(provider: IntegrationProviderId): IntegrationProviderRegistration | undefined {
        return this.snapshot.providersById.get(provider);
    }

    getConnector(provider: IntegrationProviderId): IntegrationConnector | undefined {
        return this.get(provider)?.connector;
    }

    isKnownProvider(provider: string): boolean {
        return IntegrationProviderIdSchema.safeParse(provider).success
            && this.get(provider) !== undefined;
    }

    labelFor(provider: IntegrationProviderId): string {
        return this.get(provider)?.label ?? provider;
    }
}

function emptySnapshot(): IntegrationRegistrySnapshot {
    return Object.freeze({
        activationDigest: '',
        providers: Object.freeze([]),
        providersById: new Map(),
    });
}

function freezeRegistration(
    registration: IntegrationProviderRegistration,
): IntegrationProviderRegistration {
    return Object.freeze({
        ...registration,
        ...(registration.capabilities === undefined
            ? {}
            : {capabilities: Object.freeze({...registration.capabilities})}),
        ...(registration.packageBinding === undefined
            ? {}
            : {packageBinding: Object.freeze({...registration.packageBinding})}),
    });
}

function compareRegistrations(
    left: IntegrationProviderRegistration,
    right: IntegrationProviderRegistration,
): number {
    return (left.order ?? 1000) - (right.order ?? 1000)
        || left.label.localeCompare(right.label)
        || left.id.localeCompare(right.id);
}
