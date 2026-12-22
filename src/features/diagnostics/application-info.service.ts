import fs from 'node:fs';
import path from 'node:path';
import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import {AppConfig} from '../../platform/config/app.config';
import {
    ApplicationMetadataSchema,
    type ApplicationMetadata,
} from './diagnostics.types';

const PackageMetadataSchema = z.object({
    name: z.string().trim().min(1),
    version: z.string().trim().min(1),
}).loose();

const DEFAULT_APP_NAME = 'sprout';
const DEFAULT_APP_VERSION = 'unknown';

@Injectable()
export class ApplicationInfoService {
    private readonly packageMetadata = readPackageMetadata();

    constructor(private readonly config: AppConfig) {}

    snapshot(): ApplicationMetadata {
        return ApplicationMetadataSchema.parse({
            name: optionalEnvironmentValue('APP_NAME') ?? this.packageMetadata?.name ?? DEFAULT_APP_NAME,
            version: optionalConfiguredValue(this.config.appVersion)
                ?? this.packageMetadata?.version
                ?? DEFAULT_APP_VERSION,
            revision: optionalConfiguredValue(this.config.appRevision),
            buildTime: optionalIsoValue(this.config.appBuildTime),
            nodeVersion: process.version,
            platform: process.platform,
            architecture: process.arch,
            pid: process.pid,
            uptimeSeconds: process.uptime(),
        });
    }
}

function readPackageMetadata(): z.infer<typeof PackageMetadataSchema> | null {
    const candidates = [
        path.resolve(process.cwd(), 'package.json'),
        path.resolve(__dirname, '../../../package.json'),
        path.resolve(__dirname, '../../../../package.json'),
    ];
    for (const candidate of candidates) {
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(candidate, 'utf8'));
            const result = PackageMetadataSchema.safeParse(parsed);
            if (result.success) return result.data;
        } catch {
            continue;
        }
    }
    return null;
}

function optionalEnvironmentValue(name: string): string | null {
    const value = process.env[name]?.trim();
    return value ? value : null;
}

function optionalConfiguredValue(value: string): string | null {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function optionalIsoValue(input: string): string | null {
    const value = optionalConfiguredValue(input);
    if (!value) return null;
    const parsed = z.iso.datetime({offset: true}).safeParse(value);
    return parsed.success ? new Date(parsed.data).toISOString() : null;
}
