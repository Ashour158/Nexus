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
