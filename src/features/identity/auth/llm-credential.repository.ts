import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import type {LlmProvider, StoredCredential} from './auth.types';
import {LlmCredentialEntity} from './entities/llm-credential.entity';
import {TokenCipherService} from './token-cipher.service';

@Injectable()
export class LlmCredentialRepository {
    constructor(
        @InjectRepository(LlmCredentialEntity)
        private readonly repo: Repository<LlmCredentialEntity>,
        private readonly cipher: TokenCipherService,
    ) {}

    async findCredential(
        provider: LlmProvider,
        userId: string,
    ): Promise<StoredCredential | null> {
        if (!userId) {
            throw new Error('userId is required to look up an LLM credential.');
        }
        const entity = await this.repo.findOne({where: {provider, userId}});
        return entity ? this.toStored(entity) : null;
    }

    async saveCredential(
        provider: LlmProvider,
        accessToken: string,
        userId: string,
    ): Promise<void> {
        if (!userId) {
            throw new Error('userId is required to save an LLM credential.');
        }
        await this.repo.upsert(
            {provider, userId, accessToken: this.cipher.encrypt(accessToken)},
            {conflictPaths: ['provider', 'userId']},
        );
    }

    async deleteCredential(provider: LlmProvider, userId: string): Promise<void> {
        if (!userId) {
            throw new Error('userId is required to delete an LLM credential.');
        }
        await this.repo.delete({provider, userId});
    }

    private toStored(entity: LlmCredentialEntity): StoredCredential {
        return {
            provider: entity.provider as LlmProvider,
            ownerUserId: entity.userId,
            accessToken: this.cipher.decrypt(entity.accessToken),
        };
    }
}
