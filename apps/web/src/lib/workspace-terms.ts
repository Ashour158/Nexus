// Labels only. Permissions and feature flags must always use their own checks.
const storageKey = 'nexus-workspace-terms-v1';
const keys = ['termDeals','termQuotes','termContacts','termAccounts','termLeads','termTickets'];
type Terms = Record<string, string>;
function labels(value: unknown): Terms {
  const result: Terms = {};
  if (value && typeof value === 'object') {
    for (const key of keys) {
      const label = (value as Record<string, unknown>)[key];
      if (typeof label === 'string' && label.trim()) result[key] = label.trim().slice(0, 80);
    }
  }
  return result;
}

let pending: { scope: string; request: Promise<Terms> } | undefined;
let generation = 0;
const changes = new WeakSet<Event>();

export function workspaceTerms(tenant: string, user: string, change?: Event): Promise<Terms> {
  const scope = JSON.stringify([tenant, user]);
  if (change && !changes.has(change)) {
    changes.add(change);
    generation++;
    pending = undefined;
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be disabled. */ }
  }
  if (pending?.scope === scope) return pending.request;
  try {
    const cached = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    const age = Date.now() - cached?.at;
    if (cached?.scope === scope && age >= 0 && age < 20000) return Promise.resolve(labels(cached.data));
  } catch { /* Re-fetch malformed or unavailable storage. */ }

  const current = ++generation;
  const request = fetch('/bff/auth/me/workspace-navigation', { cache: 'no-store' })
    .then(async response => {
      if (!response.ok) return {};
      const data = labels((await response.json()).data);
      if (current !== generation) return {};
      try {
        sessionStorage.setItem(storageKey, JSON.stringify({scope, data, at: Date.now()}));
      } catch { /* The active page can still use the labels. */ }
      return data;
    })
    .catch(() => ({}))
    .finally(() => { if (current === generation) pending = undefined; });
  pending = {scope, request};
  return request;
}
