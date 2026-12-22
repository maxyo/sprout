import type {SproutHttpClient} from './sprout-client';
import type {EvalFormationResponse} from './sprout-contracts';

export class FormationJobWatcher {
    private readonly client: SproutHttpClient;

    constructor(client: SproutHttpClient) {
        this.client = client;
    }

    async waitForCompletion(
        sourceRunId: number,
        options: {timeoutMs: number; pollMs?: number},
    ): Promise<EvalFormationResponse> {
        const pollMs = options.pollMs ?? 500;
        const deadline = Date.now() + options.timeoutMs;
        let observed = false;
        let lastStatus = 'missing';
        for (;;) {
            const response = await this.client.formation(sourceRunId);
            lastStatus = response.status;
            if (response.status !== 'missing') {
                observed = true;
                if (response.status === 'completed') return response;
                if (response.status === 'failed') {
                    throw new Error(
                        `Formation job for source run ${String(sourceRunId)} failed: `
                        + (response.errorCode ?? 'unknown error'),
                    );
                }
            }
            if (Date.now() >= deadline) break;
            await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
        }
        if (!observed) {
            throw new Error(
                `No formation job was observed for source run ${String(sourceRunId)} within `
                + `${String(options.timeoutMs)}ms. Check memory.formation.mode, the agent's `
                + 'memory.formation flag and admission limits.',
            );
        }
        throw new Error(
            `Formation job for source run ${String(sourceRunId)} did not complete within `
            + `${String(options.timeoutMs)}ms (last status ${lastStatus})`,
        );
    }
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}
