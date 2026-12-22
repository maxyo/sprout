import {Injectable} from '@nestjs/common';
import {PackageRuntimeRegistryService} from '../workflows/catalog/package-runtime-registry.service';
import {
    buildMemoryGraphDefinitions,
    EMPTY_MEMORY_GRAPH_DEFINITIONS,
    type MemoryGraphDefinitions,
} from './memory-graph-definitions';

export type {MemoryGraphDefinitions} from './memory-graph-definitions';

@Injectable()
export class MemoryEntityRegistryService {
    constructor(private readonly packages: PackageRuntimeRegistryService) {}

    collect(): MemoryGraphDefinitions {
        const snapshot = this.packages.activeSnapshot();
        if (snapshot === null) return EMPTY_MEMORY_GRAPH_DEFINITIONS;
        return buildMemoryGraphDefinitions(snapshot);
    }
}
