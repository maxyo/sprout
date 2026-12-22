import {Injectable} from '@nestjs/common';
import {Tool, type SproutMutationToolContext, type SproutToolContext} from '@sprout/sdk';
import {
    DatabaseInspectSchemaInputSchema,
    DatabaseInspectSchemaOutputSchema,
    DatabasePingInputSchema,
    DatabasePingOutputSchema,
    DatabaseQueryInputSchema,
    DatabaseQueryOutputSchema,
} from '../contracts';
import {DatabaseClientService} from '../integrations/database-client.service';
import {resolveDatabaseQueryApproval} from '../integrations/database-query-approval';

@Injectable()
export class DatabaseToolGroup {
    constructor(private readonly client: DatabaseClientService) {}

    @Tool({
        name: 'database_ping',
        description: 'Check that the selected database connection is reachable.',
        integrationIds: ['database'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: DatabasePingInputSchema,
        output: DatabasePingOutputSchema,
    })
    async ping(input: unknown, context: SproutToolContext) {
        DatabasePingInputSchema.parse(input);
        return await this.client.ping(context);
    }

    @Tool({
        name: 'database_inspect_schema',
        description: 'Inspect tables and columns in the selected database without requiring mutation approval. Returns bounded schema metadata, not table rows.',
        integrationIds: ['database'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: DatabaseInspectSchemaInputSchema,
        output: DatabaseInspectSchemaOutputSchema,
    })
    async inspectSchema(input: unknown, context: SproutToolContext) {
        return await this.client.inspectSchema(input, context);
    }

    @Tool({
        name: 'database_query',
        description: 'Execute one arbitrary PostgreSQL statement with bound parameters: inspect catalogs, read data, write data or change schema. The returned rows are bounded; affected rows are not. Non-idempotent: do not replay an uncertain outcome.',
        integrationIds: ['database'],
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        resolveApproval: resolveDatabaseQueryApproval,
        surfaces: ['agent', 'workflow'],
        input: DatabaseQueryInputSchema,
        output: DatabaseQueryOutputSchema,
    })
    async query(input: unknown, context: SproutMutationToolContext) {
        return await this.client.query(input, context);
    }
}
