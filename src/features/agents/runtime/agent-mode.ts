import type {RunMode} from '../../../shared/contracts/app.types';

export function resolveRuntimeMode(params: {
    agentName: string;
    configuredMode?: RunMode;
    explicitMode?: RunMode;
}): RunMode {
    const mode = params.explicitMode ?? params.configuredMode;
    if (!mode) {
        throw new Error(`Agent "${params.agentName}" has no configured runtime mode.`);
    }
    return mode;
}
