import {Injectable} from '@nestjs/common';
import {
    SproutWorkflowFailureError,
    Tool,
    type SproutMutationToolContext,
    type SproutToolContext,
} from '@sprout/sdk';
import {CallResultSchema} from '../contracts/http-call';
import {
    OpenApiGetOperationInputSchema,
    OpenApiGetOperationResultSchema,
    OpenApiProbeInputSchema,
    OpenApiRequestInputSchema,
    OpenApiSearchInputSchema,
    OpenApiSearchResultSchema,
} from '../contracts/openapi';
import {HttpTargetService} from '../integrations/http-target.service';
import {OpenApiCatalogService} from '../integrations/openapi-catalog.service';

const HTTP_TARGET_INTEGRATION_IDS = ['http-target'] as const;

export const OPENAPI_SEARCH_TOOL = 'openapi_search_operations';
export const OPENAPI_GET_TOOL = 'openapi_get_operation';
export const OPENAPI_PROBE_TOOL = 'openapi_probe';
export const OPENAPI_REQUEST_TOOL = 'openapi_request';

@Injectable()
export class HttpTargetToolGroup {
    constructor(
        private readonly http: HttpTargetService,
        private readonly openapi: OpenApiCatalogService,
    ) {}

    @Tool({
        name: OPENAPI_SEARCH_TOOL,
        description: 'Search operations from the bound target OpenAPI document. Returns the current contract digest.',
        integrationIds: HTTP_TARGET_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: OpenApiSearchInputSchema,
        output: OpenApiSearchResultSchema,
    })
    async search(rawInput: unknown, context: SproutToolContext): Promise<unknown> {
        const input = OpenApiSearchInputSchema.parse(rawInput);
        const {config} = this.http.resolveInvocation(context);
        const catalog = await this.openapi.load(config, context.host);
        return this.openapi.search(catalog, input.query, input.limit);
    }

    @Tool({
        name: OPENAPI_GET_TOOL,
        description: 'Get the exact parameters, request-body schemas and response statuses for one OpenAPI operation.',
        integrationIds: HTTP_TARGET_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: OpenApiGetOperationInputSchema,
        output: OpenApiGetOperationResultSchema,
    })
    async getOperation(rawInput: unknown, context: SproutToolContext): Promise<unknown> {
        const input = OpenApiGetOperationInputSchema.parse(rawInput);
        const {config} = this.http.resolveInvocation(context);
        const catalog = await this.openapi.load(config, context.host);
        assertContractDigest(input.contractDigest, catalog.digest);
        return OpenApiGetOperationResultSchema.parse({
            contractDigest: catalog.digest,
            operation: this.openapi.operation(catalog, input.operationKey),
        });
    }

    @Tool({
        name: OPENAPI_PROBE_TOOL,
        description: 'Execute one GET, HEAD or OPTIONS operation declared by the bound OpenAPI document.',
        integrationIds: HTTP_TARGET_INTEGRATION_IDS,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: OpenApiProbeInputSchema,
        output: CallResultSchema,
    })
    async probe(rawInput: unknown, context: SproutToolContext): Promise<unknown> {
        const input = OpenApiProbeInputSchema.parse(rawInput);
        const {config} = this.http.resolveInvocation(context);
        const catalog = await this.openapi.load(config, context.host);
        const request = this.openapi.prepareCall(config, catalog, input, false);
        return this.http.call(request, context, {allowStateChange: false});
    }

    @Tool({
        name: OPENAPI_REQUEST_TOOL,
        description: 'Execute one state-changing operation declared by the bound OpenAPI document through the durable action journal.',
        integrationIds: HTTP_TARGET_INTEGRATION_IDS,
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'none',
        input: OpenApiRequestInputSchema,
        output: CallResultSchema,
    })
    async request(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<unknown> {
        const input = OpenApiRequestInputSchema.parse(rawInput);
        const {config} = this.http.resolveInvocation(context);
        const catalog = await this.openapi.load(config, context.host);
        if (input.contractDigest !== catalog.digest) {
            throw new SproutWorkflowFailureError(
                'The OpenAPI contract changed before the state-changing request was dispatched.',
                {
                    kind: 'external_terminal',
                    code: 'qa.openapi_contract_changed',
                    retryable: false,
                    sideEffectState: 'none',
                },
            );
        }
        const request = this.openapi.prepareCall(config, catalog, input, true);
        return this.http.call(request, context, {allowStateChange: true});
    }
}

function assertContractDigest(expected: string, actual: string): void {
    if (expected !== actual) {
        throw new TypeError(`OpenAPI contract changed: expected ${expected}, current ${actual}.`);
    }
}
