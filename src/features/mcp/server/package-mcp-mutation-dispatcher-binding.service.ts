import {Injectable, type OnModuleInit} from '@nestjs/common';
import {
    PackageMcpMutationDispatcherRegistry,
    PackageMcpMutationDispatcherService,
} from './package-mcp-mutation-dispatcher.service';

@Injectable()
export class PackageMcpMutationDispatcherBindingService implements OnModuleInit {
    constructor(
        private readonly registry: PackageMcpMutationDispatcherRegistry,
        private readonly dispatcher: PackageMcpMutationDispatcherService,
    ) {}

    onModuleInit(): void {
        this.registry.register(this.dispatcher);
    }
}
