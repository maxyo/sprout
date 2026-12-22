import {Module} from '@nestjs/common';
import {McpCoreModule} from './mcp-core.module';

@Module({
    imports: [McpCoreModule],
    exports: [McpCoreModule],
})
export class McpTransportModule {}
