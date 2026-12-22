import {Injectable} from '@nestjs/common';
import {AppConfig} from '../../platform/config/app.config';
import {ProcessRunnerService} from '../../platform/process-runner/process-runner.service';
import {
    type DockerStorageConfig,
} from './storage.config';

const DOCKER_COMMAND_TIMEOUT_MS = 60_000;
const MAX_DOCKER_OUTPUT_BYTES = 64 * 1_024;

export class DockerStorageBackendError extends Error {
    constructor(
        message: string,
        readonly operation: 'create' | 'delete',
    ) {
        super(message);
        this.name = 'DockerStorageBackendError';
    }
}

@Injectable()
export class DockerStorageBackendService {
    constructor(
        private readonly config: AppConfig,
        private readonly processRunner: ProcessRunnerService,
    ) {}

    getConfig(): DockerStorageConfig {
        return this.config.storagesDocker;
    }

    getBackendRef(storageId: string): string {
        return buildDockerStorageVolumeName(storageId);
    }

    async create(storageId: string): Promise<string> {
        const backendRef = this.getBackendRef(storageId);
        const config = this.getConfig();
        const args = [
            'volume',
            'create',
            '--driver',
            config.driver,
            '--label',
            'sprout.managed=true',
            '--label',
            `sprout.storage.id=${storageId}`,
        ];
        for (const [key, value] of Object.entries(config.driverOptions).sort(([left], [right]) =>
            left.localeCompare(right))) {
            args.push('--opt', `${key}=${value}`);
        }
        args.push(backendRef);
        const result = await this.runDocker(args);
        if (result.code !== 0) {
            throw new DockerStorageBackendError(
                `Failed to create Docker storage volume: ${formatDockerFailure(result)}`,
                'create',
            );
        }
        await this.verifyVolume(backendRef, storageId, config);
        return backendRef;
    }

    async delete(backendRef: string, storageId: string): Promise<void> {
        const inspected = await this.runDocker([
            'volume',
            'inspect',
            '--format',
            '{{json .}}',
            backendRef,
        ]);
        if (isMissingDockerVolume(inspected.stderr)) return;
        if (inspected.code !== 0) {
            throw new DockerStorageBackendError(
                `Failed to verify Docker storage volume before deletion: ${formatDockerFailure(inspected)}`,
                'delete',
            );
        }
        let volume: unknown;
        try {
            volume = JSON.parse(inspected.stdout.trim()) as unknown;
        } catch {
            throw new DockerStorageBackendError(
                'Docker storage volume inspection returned invalid JSON before deletion.',
                'delete',
            );
        }
        if (!isRecord(volume)
            || volume.Name !== backendRef
            || !hasManagedStorageLabel(volume.Labels, storageId)) {
            throw new DockerStorageBackendError(
                'Refusing to delete a Docker volume whose managed storage identity does not match the registry.',
                'delete',
            );
        }
        const result = await this.runDocker(['volume', 'rm', backendRef]);
        if (result.code === 0 || isMissingDockerVolume(result.stderr)) return;
        throw new DockerStorageBackendError(
            `Failed to delete Docker storage volume: ${formatDockerFailure(result)}`,
            'delete',
        );
    }

    private async verifyVolume(
        backendRef: string,
        storageId: string,
        config: DockerStorageConfig,
    ): Promise<void> {
        const result = await this.runDocker([
            'volume',
            'inspect',
            '--format',
            '{{json .}}',
            backendRef,
        ]);
        if (result.code !== 0) {
            throw new DockerStorageBackendError(
                `Failed to verify Docker storage volume: ${formatDockerFailure(result)}`,
                'create',
            );
        }
        let inspected: unknown;
        try {
            inspected = JSON.parse(result.stdout.trim()) as unknown;
        } catch {
            throw new DockerStorageBackendError(
                'Docker storage volume inspection returned invalid JSON.',
                'create',
            );
        }
        if (!isRecord(inspected)
            || inspected.Name !== backendRef
            || inspected.Driver !== config.driver
            || !hasManagedStorageLabel(inspected.Labels, storageId)
            || !hasExpectedDriverOptions(inspected.Options, config.driverOptions)) {
            throw new DockerStorageBackendError(
                'Docker storage volume identity or driver configuration does not match the registry.',
                'create',
            );
        }
    }

    private runDocker(args: string[]): Promise<ProcessResult> {
        return new Promise<ProcessResult>((resolve) => {
            let child: ReturnType<ProcessRunnerService['spawn']>;
            try {
                child = this.processRunner.spawn('docker', args, {
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (error) {
                resolve({
                    code: null,
                    signal: null,
                    stdout: '',
                    stderr: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            let stdout = '';
            let stderr = '';
            let settled = false;
            const append = (current: string, chunk: unknown): string => {
                if (Buffer.byteLength(current, 'utf8') >= MAX_DOCKER_OUTPUT_BYTES) return current;
                const remaining = MAX_DOCKER_OUTPUT_BYTES - Buffer.byteLength(current, 'utf8');
                return current + Buffer.from(String(chunk)).subarray(0, remaining).toString('utf8');
            };
            child.stdout?.on('data', (chunk: unknown) => {
                stdout = append(stdout, chunk);
            });
            child.stderr?.on('data', (chunk: unknown) => {
                stderr = append(stderr, chunk);
            });
            const finish = (result: ProcessResult): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve(result);
            };
            const timeout = setTimeout(() => {
                child.kill('SIGKILL');
                finish({
                    code: null,
                    signal: 'SIGKILL',
                    stdout,
                    stderr: `${stderr}\nDocker command timed out.`,
                });
            }, DOCKER_COMMAND_TIMEOUT_MS);
            timeout.unref();
            child.on('error', (error) => {
                finish({code: null, signal: null, stdout, stderr: `${stderr}\n${error.message}`});
            });
            child.on('close', (code, signal) => {
                finish({code, signal, stdout, stderr});
            });
        });
    }
}

type ProcessResult = {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
};

export function buildDockerStorageVolumeName(storageId: string): string {
    return `sprout-storage-${storageId.replace(/-/g, '').toLowerCase()}`;
}

function isMissingDockerVolume(stderr: string): boolean {
    return /no such volume/i.test(stderr);
}

function formatDockerFailure(result: ProcessResult): string {
    const detail = result.stderr.trim() || result.stdout.trim() || 'no process output';
    const status = result.code === null
        ? `signal ${result.signal ?? 'unknown'}`
        : `exit code ${result.code}`;
    return `${status}: ${detail}`.slice(0, 2_000);
}

function hasManagedStorageLabel(value: unknown, storageId: string): boolean {
    return isRecord(value)
        && value['sprout.managed'] === 'true'
        && value['sprout.storage.id'] === storageId;
}

function hasExpectedDriverOptions(value: unknown, expected: Record<string, string>): boolean {
    const actual = value === null ? {} : value;
    if (!isRecord(actual)) return false;
    const actualEntries = Object.entries(actual);
    const expectedEntries = Object.entries(expected);
    if (actualEntries.length !== expectedEntries.length) return false;
    return expectedEntries.every(([key, option]) => actual[key] === option);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
