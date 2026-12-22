import {randomUUID} from 'node:crypto';

const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_]+)\}\}/g;

export type TrialIdentity = {
    caseId: string;
    subject: string;
    provider: string;
    trialIndex: number;
};

export function buildTrialVars(
    declaredVars: Record<string, string>,
    identity: TrialIdentity,
): Record<string, string> {
    const unique = `${identity.caseId}-${identity.subject}-${identity.provider}-t${identity.trialIndex}-${randomUUID().slice(0, 8)}`;
    const builtins: Record<string, string> = {unique};
    const resolved: Record<string, string> = {...builtins};
    for (const [name, value] of Object.entries(declaredVars)) {
        resolved[name] = substitute(value, resolved, `vars.${name}`);
    }
    return resolved;
}

export function renderTemplate(template: string, vars: Record<string, string>, location: string): string {
    return substitute(template, vars, location);
}

function substitute(template: string, vars: Record<string, string>, location: string): string {
    return template.replace(PLACEHOLDER_RE, (_match, name: string) => {
        const value = vars[name];
        if (value === undefined) {
            throw new Error(`Unknown template placeholder {{${name}}} in ${location}`);
        }
        return value;
    });
}
