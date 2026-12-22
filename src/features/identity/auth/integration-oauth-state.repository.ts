import {TokenCipherService} from './token-cipher.service';
import {IntegrationOAuthTargetSchema, type IntegrationOAuthTarget} from './integration-oauth-target';
import {IntegrationConnectionConfigSchema} from '../users/integration-connection.repository';
import {createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {Injectable, Logger} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {LessThan, Repository} from 'typeorm';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import {AppConfig} from '../../../platform/config/app.config';
import {IntegrationOAuthStateEntity} from './entities/integration-oauth-state.entity';
import {IntegrationProviderIdSchema} from '@sprout/sdk';
import type {IntegrationConnectorConfig} from '../../integrations/core';

const STATE_TTL_MS = 10 * 60 * 1000;

export type ConsumedOAuthState = {
    userId: string;
    provider: IntegrationProvider;
    integrationConfig: IntegrationConnectorConfig;
    target: IntegrationOAuthTarget | null;
};

@Injectable()
export class IntegrationOAuthStateRepository {
    private readonly logger = new Logger(IntegrationOAuthStateRepository.name);
    private readonly secret: string;

    constructor(
        @InjectRepository(IntegrationOAuthStateEntity)
        private readonly repo: Repository<IntegrationOAuthStateEntity>,
        configService: AppConfig,
        private readonly cipher: TokenCipherService = new TokenCipherService(configService),
    ) {
        this.secret = configService.integrationEncryptionKey.reveal();
    }

    async create(
        state: string,
        userId: string,
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
        target?: IntegrationOAuthTarget,
    ): Promise<void> {
        await this.pruneExpired();
        const targetJson = target ? JSON.stringify(IntegrationOAuthTargetSchema.parse(target)) : null;
        const configJson = this.cipher.encrypt(JSON.stringify(IntegrationConnectionConfigSchema.parse(integrationConfig)));
        await this.repo.save(
            this.repo.create({
                state,
                userId,
                provider,
                signature: this.sign(state, userId, provider, configJson, targetJson),
                configJson, targetJson,
                expiresAt: new Date(Date.now() + STATE_TTL_MS),
            }),
        );
    }

    async consume(state: string): Promise<ConsumedOAuthState | null> {
        const consumedState = `consumed:${randomUUID()}`;
        const result = await this.repo.update({state}, {state: consumedState});
        if (result.affected !== 1) return null;

        const entity = await this.repo.findOne({where: {state: consumedState}});
        await this.repo.delete({state: consumedState});
        if (!entity) return null;
        if (entity.expiresAt.getTime() < Date.now()) {
            return null;
        }
        const provider = parseIntegrationProvider(entity.provider);
        if (!provider) return null;
        const expected = this.sign(state, entity.userId, provider, entity.configJson, entity.targetJson);
        if (!this.signaturesMatch(expected, entity.signature)) {
            this.logger.warn('Rejected OAuth state with mismatched signature.');
            return null;
        }
        return {
            userId: entity.userId,
            provider,
            integrationConfig: IntegrationConnectionConfigSchema.parse(JSON.parse(this.cipher.decrypt(entity.configJson)) as unknown),
            target: entity.targetJson ? IntegrationOAuthTargetSchema.parse(JSON.parse(entity.targetJson) as unknown) : null,
        };
    }

    private sign(state: string, userId: string, provider: string, config: string, target: string | null): string {
        return createHmac('sha256', this.secret).update(JSON.stringify([state, userId, provider, config, target])).digest('hex');
    }

    private signaturesMatch(expected: string, actual: string): boolean {
        const expectedBuf = Buffer.from(expected);
        const actualBuf = Buffer.from(actual);
        if (expectedBuf.length !== actualBuf.length) return false;
        return timingSafeEqual(expectedBuf, actualBuf);
    }

    private async pruneExpired(): Promise<void> {
        await this.repo.delete({expiresAt: LessThan(new Date())});
    }
}

function parseIntegrationProvider(value: unknown): IntegrationProvider | null {
    if (typeof value !== 'string') return null;
    return IntegrationProviderIdSchema.safeParse(value).success ? value : null;
}
