import type { Dataset } from './bi-types';

const resources: Partial<Record<Dataset, string>> = {
  revenue: 'deals', orders: 'quotes', commissions: 'commission', subscriptions: 'billing',
};

// Mirror analytics-service's dataset grants. Live queries still recheck field and sharing rules.
export function mayListFields(dataset: Dataset, roles: string[], can: (permission: string) => boolean) {
  const resource = resources[dataset] ?? dataset;
  return can('analytics:read') && !(resource === 'deals' && roles.includes('READ_ONLY')) &&
    can(resource + ':read:all');
}
