import type {RunScopeSource} from '../../../shared/contracts/app.types';

export type ResolvedRunScope = {
  scopeId: string;
  scopeSource: RunScopeSource;
};

export function normalizeScopeId(scopeId?: string): string | null {
  if (typeof scopeId !== 'string') return null;
  const trimmed = scopeId.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

export function inferScopeSource(scopeId: string): RunScopeSource {
  const separator = scopeId.indexOf(':');
  if (separator <= 0) return 'manual';
  const prefix = scopeId.slice(0, separator).toLowerCase();
  if (prefix === 'jira') return 'jira';
  if (prefix === 'slack') return 'slack';
  if (prefix === 'telegram' || prefix === 'tg') return 'telegram';
  if (prefix === 'mcp') return 'mcp';
  if (prefix === 'schedule') return 'schedule';
  return 'manual';
}

export function resolveRunScope(
  issueKey?: string,
  scopeId?: string,
  scopeSource?: RunScopeSource,
): ResolvedRunScope | null {
  const normalizedScopeId = normalizeScopeId(scopeId);
  if (normalizedScopeId) {
    return {
      scopeId: normalizedScopeId,
      scopeSource: scopeSource ?? inferScopeSource(normalizedScopeId),
    };
  }
  const normalizedIssueKey = normalizeScopeId(issueKey);
  if (!normalizedIssueKey) return null;
  return {
    scopeId: `jira:${normalizedIssueKey}`,
    scopeSource: 'jira',
  };
}

export function resolveDefaultJiraScopeId(issueKey: string): string {
  const normalizedIssueKey = normalizeScopeId(issueKey);
  if (!normalizedIssueKey) return 'jira:unknown';
  return `jira:${normalizedIssueKey}`;
}
