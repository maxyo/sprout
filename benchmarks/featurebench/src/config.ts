import fs from 'node:fs';
import {BenchmarkConfigSchema, type BenchmarkConfig} from './contracts';
import {CONFIG_PATH} from './paths';

export function loadConfig(): BenchmarkConfig {
    return BenchmarkConfigSchema.parse(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as unknown);
}
