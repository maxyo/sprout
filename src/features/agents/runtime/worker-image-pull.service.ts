import {Injectable, Logger, OnApplicationBootstrap} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {AgentMetricsService} from '../../../platform/metrics/agent-metrics.service';
import {ProcessRunnerService} from '../../../platform/process-runner/process-runner.service';

const PULL_TIMEOUT_MS = 30 * 60 * 1000;

@Injectable()
export class WorkerImagePullService implements OnApplicationBootstrap {
    private readonly logger = new Logger(WorkerImagePullService.name);

    constructor(
        private readonly configService: AppConfig,
        private readonly processRunner: ProcessRunnerService,
        private readonly metrics: AgentMetricsService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        const image = this.configService.llmRuntimeDockerImage?.trim();
        if (!image) return;

        const local = await this.runDockerCommand(['image', 'inspect', image], 10_000, false).catch(() => null);
        if (local === 0) {
            this.logger.log(`Worker image is already available locally: ${image}`);
            return;
        }
        void this.pullWorkerImage(image);
    }

    private async pullWorkerImage(image: string): Promise<void> {
        this.logger.log(`Pre-pulling worker image: ${image}`);
        const start = Date.now();
        try {
            const code = await this.runDockerCommand(['pull', image], PULL_TIMEOUT_MS, true);
            const seconds = ((Date.now() - start) / 1000).toFixed(1);
            if (code === 0) {
                this.logger.log(`Worker image ready (${seconds}s): ${image}`);
            } else {
                this.metrics.recordRuntimeError({area: 'worker', errorType: 'docker_pull_failed'});
                const codeText = code === null ? 'unknown' : code.toString();
                this.logger.warn(
                    `docker pull ${image} exited with code ${codeText} after ${seconds}s — first run will fall back to lazy pull.`,
                );
            }
        } catch (error) {
            this.metrics.recordRuntimeError({area: 'worker', errorType: errorType(error)});
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(
                `docker pull ${image} failed: ${message} — first run will fall back to lazy pull.`,
            );
        }
    }

    private runDockerCommand(args: string[], timeoutMs: number, reportProgress: boolean): Promise<number | null> {
        return new Promise((resolve) => {
            const child = this.processRunner.spawn('docker', args, {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let lastProgress = '';
            child.stdout?.on('data', (chunk: Buffer | string) => {
                lastProgress = String(chunk).trim().split('\n').pop() ?? '';
            });
            child.stderr?.on('data', (chunk: Buffer | string) => {
                lastProgress = String(chunk).trim().split('\n').pop() ?? '';
            });
            const heartbeat = setInterval(() => {
                if (reportProgress && lastProgress) this.logger.log(`docker ${args.join(' ')}: ${lastProgress}`);
            }, 30_000);
            heartbeat.unref();
            let killTimer: NodeJS.Timeout | undefined;
            const timeout = setTimeout(() => {
                this.logger.warn(`docker ${args.join(' ')} exceeded ${timeoutMs / 1000}s — killing.`);
                child.kill('SIGTERM');
                killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
                killTimer.unref();
            }, timeoutMs);
            timeout.unref();
            child.on('error', (error) => {
                clearTimeout(timeout);
                clearTimeout(killTimer);
                clearInterval(heartbeat);
                resolve(null);
                this.logger.warn(`docker command error: ${error.message}`);
            });
            child.on('close', (code) => {
                clearTimeout(timeout);
                clearTimeout(killTimer);
                clearInterval(heartbeat);
                resolve(code);
            });
        });
    }
}

function errorType(error: unknown): string {
    return error instanceof Error && error.name ? error.name : 'error';
}
