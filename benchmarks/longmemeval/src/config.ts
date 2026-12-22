import fs from 'node:fs';
import {BenchmarkConfigSchema, type BenchmarkConfig} from './contracts';
import {CONFIG_PATH} from './paths';

export function loadConfig(): BenchmarkConfig {
    const source = fs.readFileSync(CONFIG_PATH, 'utf8');
    return BenchmarkConfigSchema.parse(JSON.parse(source) as unknown);
}
