import {getEvalTransportCursor, getEvalTransportSnapshot} from '../helpers/eval-client';
import type {TransportSnapshot} from '../overlay/src/eval/eval-transport-diagnostics';
import type {EvalTrialResult} from './report';

export type EvalTransportDiagnostics =
    | {status: 'captured'; snapshot: TransportSnapshot}
    | {status: 'unavailable'; reason: 'baseline_failed' | 'snapshot_failed'};

export async function runTrialWithTransportDiagnostics(
    run: () => Promise<EvalTrialResult>,
    options: {
        baseUrl: string;
        getCursor?: typeof getEvalTransportCursor;
        getSnapshot?: typeof getEvalTransportSnapshot;
    },
): Promise<EvalTrialResult> {
    const timeoutMs = 5_000;
    let afterEventId: number | null = null;
    try {
        afterEventId = (await (options.getCursor ?? getEvalTransportCursor)(options.baseUrl, timeoutMs)).eventId;
    } catch {
        afterEventId = null;
    }
    const result = await run();
    let transportDiagnostics: EvalTransportDiagnostics;
    if (afterEventId === null) {
        transportDiagnostics = {status: 'unavailable', reason: 'baseline_failed'};
    } else {
        try {
            transportDiagnostics = {status: 'captured', snapshot: await (options.getSnapshot ?? getEvalTransportSnapshot)(
                options.baseUrl, afterEventId, timeoutMs,
            )};
        } catch {
            transportDiagnostics = {status: 'unavailable', reason: 'snapshot_failed'};
        }
    }
    return {...result, transportDiagnostics};
}
