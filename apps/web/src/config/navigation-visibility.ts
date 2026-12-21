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
