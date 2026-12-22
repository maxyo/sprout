import {spawn} from 'node:child_process';
import {Injectable, Logger} from '@nestjs/common';
import {z} from 'zod';
import {AppConfig} from '../platform/config/app.config';
import {
    buildDockerStorageVolumeName,
} from '../features/storages/docker-storage-backend.service';
import {StorageService} from '../features/storages/storage.service';
import type {StorageRequester} from '../features/storages/contracts/storage.contracts';

// Host path, mounted at the identical path inside the eval app container so
// the provisioning container spawned through the docker socket resolves it.
const FIXTURE_ROOT = process.env.EVAL_FIXTURES_DIR ?? '/opt/sprout/eval-fixtures';
const FIXTURE_PROVISION_TIMEOUT_MS = 180_000;
const FIXTURE_GIT_DATE = '2026-01-01T00:00:00Z';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Storage mounts resolve against the root workflow run id, so a fixture must be
// owned by the run that will mount it. The case supplies that run id up front
// and passes the same one to the evaluation launch.
// The launch saves the cell's provider credential onto this user, so it has to be
// unique per run. A shared id would leave the previous provider cell's credential
// on the user and let it win candidate selection in the next one.
export function evalFixtureUserId(workflowRunId: string): string {
    return `eval:workflow:fixture-${workflowRunId}`;
}

export const EvalFixtureStorageRequestSchema = z.object({
    fixture: z.string().min(1).max(128).regex(SAFE_NAME),
    patch: z.string().min(1).max(128).regex(SAFE_NAME).optional(),
    storageName: z.string().min(1).max(128).regex(SAFE_NAME),
    teamId: z.string().min(6).max(256).regex(/^eval:/u).optional(),
    workflowRunId: z.uuid(),
}).strict();

export type EvalFixtureStorageRequest = z.infer<typeof EvalFixtureStorageRequestSchema>;

export type EvalFixtureStorageResponse = {
    readonly storageId: string;
    readonly storageName: string;
    readonly userId: string;
    readonly baseSha: string;
    readonly headSha: string;
};

const ProvisionOutputSchema = z.object({
    baseSha: z.string().regex(/^[0-9a-f]{40}$/u),
    headSha: z.string().regex(/^[0-9a-f]{40}$/u),
}).strict();

@Injectable()
export class EvalFixtureStorageService {
    private readonly logger = new Logger(EvalFixtureStorageService.name);

    constructor(
        private readonly storages: StorageService,
        private readonly config: AppConfig,
    ) {}

    async provision(
        request: EvalFixtureStorageRequest,
        requester: StorageRequester,
    ): Promise<EvalFixtureStorageResponse> {
        const parsed = EvalFixtureStorageRequestSchema.parse(request);
        const owner = {kind: 'workflow' as const, id: parsed.workflowRunId};
        const scoped = {...requester, workflowRunId: parsed.workflowRunId};
        await this.deleteIfPresent(parsed.storageName, scoped);
        const storage = await this.storages.create({
            requester: scoped,
            owner,
            name: parsed.storageName,
            description: `Eval fixture ${parsed.fixture}.`,
            type: 'docker',
        });
        try {
            const shas = await this.materialize(
                buildDockerStorageVolumeName(storage.id),
                parsed,
            );
            return {
                storageId: storage.id,
                storageName: storage.name,
                userId: evalFixtureUserId(parsed.workflowRunId),
                baseSha: shas.baseSha,
                headSha: shas.headSha,
            };
        } catch (error) {
            await this.deleteIfPresent(parsed.storageName, scoped);
            throw error;
        }
    }

    async release(
        storageName: string,
        workflowRunId: string,
        requester: StorageRequester,
    ): Promise<void> {
        await this.deleteIfPresent(storageName, {...requester, workflowRunId});
    }

    private async deleteIfPresent(
        name: string,
        requester: StorageRequester,
    ): Promise<void> {
        try {
            const existing = await this.storages.get(requester, {name});
            await this.storages.delete({requester, reference: {id: existing.id, name}});
        } catch (error) {
            this.logger.debug(
                `eval fixture storage "${name}" was not deleted: ${String(error)}`,
            );
        }
    }

    private async materialize(
        backendRef: string,
        request: EvalFixtureStorageRequest,
    ): Promise<z.infer<typeof ProvisionOutputSchema>> {
        const image = this.config.llmRuntimeDockerImage?.trim();
        if (!image) {
            throw new Error('Eval fixture provisioning requires llm.runtimeDockerImage.');
        }
        const script = buildProvisionScript(request);
        const stdout = await runDocker([
            'run', '--rm', '--network', 'none',
            '-v', `${backendRef}:/workspace`,
            '-v', `${FIXTURE_ROOT}:${FIXTURE_ROOT}:ro`,
            '-e', `EVAL_FIXTURE=${request.fixture}`,
            '-e', `GIT_AUTHOR_DATE=${FIXTURE_GIT_DATE}`,
            '-e', `GIT_COMMITTER_DATE=${FIXTURE_GIT_DATE}`,
            ...(request.patch === undefined
                ? []
                : ['-e', `EVAL_FIXTURE_PATCH=${request.patch}`]),
            '--entrypoint', '/bin/sh',
            image,
            '-c', script,
        ]);
        const lastLine = stdout.trim().split('\n').at(-1) ?? '';
        return ProvisionOutputSchema.parse(JSON.parse(lastLine) as unknown);
    }
}

function buildProvisionScript(request: EvalFixtureStorageRequest): string {
    const applyPatch = request.patch === undefined
        ? ''
        : `git apply --whitespace=nowarn "${FIXTURE_ROOT}/$EVAL_FIXTURE/patches/$EVAL_FIXTURE_PATCH"
git add -A
git commit -qm "eval fixture head"
`;
    return `set -eu
cd /workspace
find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
cp -a "${FIXTURE_ROOT}/$EVAL_FIXTURE/repository/." .
git init -q .
git config user.email eval@sprout.invalid
git config user.name "Sprout Eval"
git add -A
git commit -qm "eval fixture base"
BASE_SHA="$(git rev-parse HEAD)"
${applyPatch}HEAD_SHA="$(git rev-parse HEAD)"
printf '{"baseSha":"%s","headSha":"%s"}\\n' "$BASE_SHA" "$HEAD_SHA"
`;
}

async function runDocker(args: readonly string[]): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const child = spawn('docker', [...args], {stdio: ['ignore', 'pipe', 'pipe']});
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('eval fixture provisioning timed out'));
        }, FIXTURE_PROVISION_TIMEOUT_MS);
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) {
                resolve(stdout);
                return;
            }
            reject(new Error(
                `eval fixture provisioning failed (status=${String(code)}): `
                + (stderr || stdout).slice(0, 2000),
            ));
        });
    });
}
