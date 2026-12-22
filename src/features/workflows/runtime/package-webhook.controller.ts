import {
    BadRequestException,
    Controller,
    Headers,
    Param,
    Post,
    RawBodyRequest,
    Req,
} from '@nestjs/common';
import type {Request} from 'express';
import {
    PackageWebhookHostService,
    type PackageWebhookIngestResult,
} from './package-webhook-host.service';

@Controller('webhooks')
export class PackageWebhookController {
    public constructor(
        private readonly webhooks: PackageWebhookHostService,
    ) {}

    // The connection ref is part of the path because the secret that authenticates a
    // delivery belongs to one connection, and it has to be known before verification.
    @Post(':provider/:connectionRef')
    ingest(
        @Param('provider') provider: string,
        @Param('connectionRef') connectionRef: string,
        @Headers() headers: unknown,
        @Req() request: RawBodyRequest<Request>,
    ): Promise<PackageWebhookIngestResult> {
        if (!(request.rawBody instanceof Uint8Array)) {
            throw new BadRequestException('Webhook request is invalid.');
        }
        return this.webhooks.ingest(provider, connectionRef, headers, request.rawBody);
    }
}
