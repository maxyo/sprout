import {Injectable, Optional} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import type {DeclaredIntegrationConnection} from './declared-integration-connections.schema';

@Injectable()
export class DeclaredIntegrationConnectionsService {
    constructor(@Optional() _config?: AppConfig) {}

    findByRef(_connectionRef: string): DeclaredIntegrationConnection | null { return null; }

    listActive(_scope: {kind: 'user' | 'team'; id: string}, _provider: string): readonly DeclaredIntegrationConnection[] { return []; }

    listActiveForOwner(_scope: {kind: 'user' | 'team'; id: string}): readonly DeclaredIntegrationConnection[] { return []; }
}
