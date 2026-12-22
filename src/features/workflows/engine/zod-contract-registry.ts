import * as zodCore from 'zod/v4/core';
import {
    ContractIdSchema,
    Sha256DigestSchema,
} from './common';

export type ZodContractIdentity = Readonly<{
    contractId: string;
    schemaDigest: string;
}>;

export type RegisteredZodContract = ZodContractIdentity & Readonly<{
    schema: zodCore.$ZodType;
}>;

export class ZodContractRegistryError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'ZodContractRegistryError';
    }
}

export class ZodContractRegistry {
    private readonly entriesByKey = new Map<string, RegisteredZodContract>();

    public register(
        identity: ZodContractIdentity,
        schema: zodCore.$ZodType,
    ): RegisteredZodContract {
        const parsed = parseIdentity(identity);
        const key = zodContractRegistryKey(parsed);
        const existing = this.entriesByKey.get(key);
        if (existing !== undefined) {
            if (existing.schema !== schema) {
                throw new ZodContractRegistryError(
                    `Zod contract "${parsed.contractId}" with digest `
                    + `"${parsed.schemaDigest}" is already bound to another schema instance.`,
                );
            }
            return existing;
        }

        const registered = Object.freeze({
            ...parsed,
            schema,
        });
        this.entriesByKey.set(key, registered);
        return registered;
    }

    public get(identity: ZodContractIdentity): RegisteredZodContract | undefined {
        const parsed = parseIdentity(identity);
        return this.entriesByKey.get(zodContractRegistryKey(parsed));
    }

    public require(identity: ZodContractIdentity): RegisteredZodContract {
        const parsed = parseIdentity(identity);
        const registered = this.entriesByKey.get(zodContractRegistryKey(parsed));
        if (registered === undefined) {
            throw new ZodContractRegistryError(
                `No live Zod schema is registered for contract "${parsed.contractId}" `
                + `with digest "${parsed.schemaDigest}".`,
            );
        }
        return registered;
    }

    public resolveContractRef(
        contractId: string,
        schemaDigest: string,
    ): RegisteredZodContract {
        const parsedContractId = ContractIdSchema.parse(contractId);
        const parsedSchemaDigest = Sha256DigestSchema.parse(schemaDigest);
        const registered = this.entriesByKey.get(zodContractRegistryKey({
            contractId: parsedContractId,
            schemaDigest: parsedSchemaDigest,
        }));
        if (registered === undefined) {
            throw new ZodContractRegistryError(
                `Contract reference "${parsedContractId}" with digest `
                + `"${parsedSchemaDigest}" has no live Zod backing.`,
            );
        }
        return registered;
    }

    public parse(identity: ZodContractIdentity, value: unknown): unknown {
        return zodCore.parse(this.require(identity).schema, value);
    }

    public safeParse(
        identity: ZodContractIdentity,
        value: unknown,
    ): zodCore.util.SafeParseResult<unknown> {
        return zodCore.safeParse(this.require(identity).schema, value);
    }

    public list(): readonly RegisteredZodContract[] {
        return Object.freeze([...this.entriesByKey.values()].sort(compareRegistrations));
    }
}

export function zodContractRegistryKey(identity: ZodContractIdentity): string {
    return `${identity.contractId.length}:${identity.contractId}${identity.schemaDigest}`;
}

function parseIdentity(identity: ZodContractIdentity): ZodContractIdentity {
    return Object.freeze({
        contractId: ContractIdSchema.parse(identity.contractId),
        schemaDigest: Sha256DigestSchema.parse(identity.schemaDigest),
    });
}

function compareRegistrations(
    left: RegisteredZodContract,
    right: RegisteredZodContract,
): number {
    return left.contractId.localeCompare(right.contractId)
        || left.schemaDigest.localeCompare(right.schemaDigest);
}
