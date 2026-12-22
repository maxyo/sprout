export class EvalTimeoutBudget {
    private readonly deadlineAt: number;

    constructor(
        readonly timeoutMs: number,
        private readonly label: string,
        private readonly now: () => number = () => performance.now(),
    ) {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
            throw new Error(`${label} timeout must be a positive safe integer, got ${timeoutMs}`);
        }
        this.deadlineAt = this.now() + timeoutMs;
    }

    remaining(operation: string): number {
        const remainingMs = Math.ceil(this.deadlineAt - this.now());
        if (remainingMs <= 0) {
            throw new Error(`${this.label} timed out after ${this.timeoutMs}ms before ${operation}`);
        }
        return remainingMs;
    }

    remainingOrNull(): number | null {
        const remainingMs = Math.ceil(this.deadlineAt - this.now());
        return remainingMs > 0 ? remainingMs : null;
    }
}
