import {Module} from '@nestjs/common';
import {provideSproutContracts, provideSproutEntities} from '@sprout/sdk/package';
import {
    CORE_PACKAGE_CONTRACTS,
} from './domain/core-package-contracts';
import {CORE_ENTITIES, CORE_RELATIONS} from './entities/core-entities';

@Module({
    providers: [
        provideSproutContracts(CORE_PACKAGE_CONTRACTS),
        provideSproutEntities(CORE_ENTITIES, CORE_RELATIONS),
    ],
})
export class CoreContractsModule {}
