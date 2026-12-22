import 'reflect-metadata';
import {DiscoveryService} from '@nestjs/core';
export {
    canonicalToolIntegrationIds,
    TOOL_METADATA_KEY,
    Tool,
} from '@sprout/sdk';
export type {ToolMetadata, ToolMethod} from '@sprout/sdk';

export const ToolGroup = DiscoveryService.createDecorator();
