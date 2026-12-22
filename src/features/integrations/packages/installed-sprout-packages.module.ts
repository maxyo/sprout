import {Module} from '@nestjs/common';
import {loadConfiguredSproutPackageImports} from './configured-sprout-packages';
import {
    INSTALLED_SPROUT_PACKAGE_IMPORTS,
    InstalledSproutPackageRegistry,
} from './installed-sprout-package-registry.service';

export const INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE = loadConfiguredSproutPackageImports();

@Module({
    imports: INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE.map(
        (installedImport) => installedImport.moduleType,
    ),
    providers: [
        {
            provide: INSTALLED_SPROUT_PACKAGE_IMPORTS,
            useValue: INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE,
        },
        InstalledSproutPackageRegistry,
    ],
    exports: [InstalledSproutPackageRegistry],
})
export class InstalledSproutPackagesModule {}
