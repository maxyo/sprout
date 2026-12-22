import {Module} from '@nestjs/common';
import {McpTransportModule} from './mcp-transport.module';

@Module({
    imports: [McpTransportModule],
    exports: [McpTransportModule],
})
export class McpModule {}
