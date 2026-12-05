// The plan account is read from the child process, never from a credential file. Every call has
// to carry the workspace scope under the name the route compares, so the payload is built here
// where a test can see it.
//
// Reads only. `login`, `logout` and `switch` are refused by `/api/accounts` because they acted on the
// Codex login this Mac already holds; a row signs into its own AIDA home through `/api/codex/accounts`.
const SCOPE = 'workspace_generation';
const changed = () => Object.assign(new Error('This window belongs to another AIDA session.'), {code: 'AIDA_SESSION_CHANGED', workspace_changed: true});

export function createPlanAccountStore({apiClient, workspaceGeneration = ''}) {
  const scope = () => ({[SCOPE]: workspaceGeneration});
  return {
    // A read that lands after the workspace rotated describes a vault this window no longer has,
    // so it is refused instead of painting another session's plan onto this one. `accountId` names the
    // Codex row whose own AIDA home the meter is read from; without one the route reports a refusal
    // rather than falling back to another row.
    read: async (refresh = false, accountId = '') => {
      const row = accountId ? encodeURIComponent(accountId) : '';
      const path = `/accounts${row ? `?account_id=${row}` : ''}`;
      const result = refresh
        ? await apiClient(path, {action: 'refresh', ...(row ? {account_id: accountId} : {}), ...scope()})
        : await apiClient(path);
      if (workspaceGeneration && result && result.workspace_generation !== workspaceGeneration) throw changed();
      return result;
    },
  };
}
