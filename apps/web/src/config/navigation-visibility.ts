import { setupAccess } from './setup-access';

const modulePermission: Record<string, string> = {
  leads: 'leads:read', contacts: 'contacts:read', accounts: 'accounts:read',
  activities: 'activities:read', tasks: 'activities:read', calendar: 'activities:read',
  deals: 'deals:read', pipeline: 'deals:read', forecast: 'deals:read',
  quotes: 'quotes:read', rfqs: 'quotes:read', 'discount-requests': 'quotes:read', orders: 'quotes:read',
  notes: 'notes:read', approvals: 'approvals:read', products: 'products:read',
  invoices: 'invoices:read', contracts: 'contracts:read', billing: 'billing:read',
  analytics: 'analytics:read', reporting: 'settings:read', commission: 'commission:read',
  workflows: 'workflows:read', 'command-center': 'workflows:read', territories: 'settings:read',
  campaigns: 'campaigns:read', chatbot: 'settings:read', portal: 'settings:read',
  integrations: 'integrations:read', 'org-chart': 'users:read', knowledge: 'knowledge:read',
  tickets: 'tickets:read', inbox: 'mailboxes:manage',
  incentives: 'incentives:read',
};

// Mirror entry permissions. Record scope and mutations remain server-authorized.
export function moduleAccess(roles: string[], admin: boolean, can: (permission: string) => boolean) {
  const setup = setupAccess(roles, admin, can);
  return (path: string) => {
    const root = path.split('/')[1];
    if (root === 'settings') return setup.allowed(path);
    if (admin) return true;
    if (root === 'status') return false;
    if (root === 'modules') return can('data:read');
    if (root === 'org-chart') return can('users:read:all') ||
      (can('reports:read:team') && can('deals:read:team'));
    if (root === 'contacts' && path.split('/')[3] === 'portal') {
      return can('contacts:read') && can('settings:read');
    }
    if (root === 'recycle-bin') return can('data:read') || (can('leads:read') && can('leads:update'));
    if (root === 'planning') return can('reports:read:team') && can('deals:read:team');
    if (path === '/campaigns/new') return can('campaigns:read') && can('campaigns:create');
    if (path === '/workflows/new') return can('workflows:read') && can('workflows:create');
    if (root === 'reports') return can('analytics:read') && can('deals:read');
    const permission = modulePermission[root];
    return !permission || can(permission);
  };
}

const features: Record<string, string> = {
  deals: 'SALES_PIPELINES', pipeline: 'SALES_PIPELINES', products: 'PRODUCT_CATALOG',
  commission: 'COMMISSION_TRACKER', incentives: 'COMMISSION_TRACKER',
  reports: 'ADVANCED_REPORTING', analytics: 'ADVANCED_REPORTING', reporting: 'ADVANCED_REPORTING',
  workflows: 'VISUAL_WORKFLOWS', modules: 'CUSTOM_MODULES', forecast: 'RULE_FORECASTING',
  sequences: 'EMAIL_SEQUENCES', cadences: 'EMAIL_SEQUENCES', calling: 'CALLING_MODULE',
  'messages/whatsapp': 'WHATSAPP_INTEGRATION',
};

export function navigationVisible(href: string, flags?: Record<string, boolean>) {
  const [, root, child] = href.split('/');
  const key = features[root + '/' + child] ?? features[root];
  return !key || flags?.[key] !== false;
}

/** Change order only. Role preferences never grant access or remove a group. */
export function roleGroups<T extends { id: string }>(groups: readonly T[], roles: readonly string[]) {
  const priority = (roles ?? []).flatMap(role => {
    if (/finance|billing|accountant|cfo/i.test(role)) return ['product-revenue', 'quoting'];
    if (/support|service|marketing/i.test(role)) return ['communications-support', 'customer'];
    if (/manager|executive|director|analyst/i.test(role)) return ['analytics-reporting', 'sales'];
    if (/admin/i.test(role)) return ['administration', 'configuration'];
    if (/sales|seller|sdr/i.test(role)) return ['sales', 'customer'];
    return [];
  });
  const rank = (group: T) => priority.includes(group.id) ? priority.indexOf(group.id) : priority.length;
  return [...groups].sort((a, b) => rank(a) - rank(b));
}
