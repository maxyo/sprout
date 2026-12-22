import {
    getSchemas,
    type SproutContract,
    type z,
} from '@sprout/sdk/package';
import * as coreContracts from '../contracts';

export const CORE_PACKAGE_CONTRACTS: readonly SproutContract[] = getSchemas(coreContracts);

export const CORE_PACKAGE_CONTRACT_SCHEMAS: Readonly<Record<string, z.ZodType>> = Object.freeze(
    Object.fromEntries(
        CORE_PACKAGE_CONTRACTS.map((contract) => [contract.id, contract.schema]),
    ),
);
