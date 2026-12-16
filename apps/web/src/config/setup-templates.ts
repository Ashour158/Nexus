/**
 * Industry setup templates.
 *
 * A new tenant arrives with a spreadsheet and a trade, not with a data model.
 * Each template is the smallest set of configuration that makes the product
 * useful on day one for one kind of business: a pipeline whose stages match how
 * that trade actually sells, the custom records that trade tracks, and the two
 * reports its owner asks for first.
 *
 * Everything here is data. `app/api/setup/apply-template/route.ts` is what turns
 * it into records, and the request shapes are taken from the real schemas
 * (@nexus/validation CreatePipelineSchema/CreateStageSchema, metadata-service
 * custom modules + fields, reporting-service saved reports).
 */

export type TemplateFieldType = 'text' | 'textarea' | 'number' | 'date' | 'select' | 'checkbox';

export interface TemplateField {
  name: string;
  label: string;
  type: TemplateFieldType;
  required?: boolean;
  options?: string[];
}

export interface TemplateModule {
  name: string;
  label: string;
  pluralLabel: string;
  fields: TemplateField[];
}

export interface TemplateStage {
  name: string;
  order: number;
  probability: number;
  isWon?: boolean;
  isLost?: boolean;
}

export interface TemplateReport {
  name: string;
  entity: 'deals' | 'activities' | 'quotes' | 'custom';
  description: string;
  groupBy?: string;
  metric?: string;
}

export interface SetupTemplate {
  id: string;
  name: string;
  nameAr: string;
  description: string;
  /** One line a buyer recognises as their own business. */
  fits: string;
  pipeline: { name: string; currency: string; stages: TemplateStage[] };
  modules: TemplateModule[];
  reports: TemplateReport[];
}

const SERVICES_TEMPLATE: SetupTemplate = {
  id: 'services',
  name: 'Services business',
  nameAr: 'شركة خدمات',
  description: 'Consulting, agency or professional services sold as engagements.',
  fits: 'You sell projects with a scope, a start date and a renewal.',
  pipeline: {
    name: 'Services pipeline',
    currency: 'SAR',
    stages: [
      { name: 'Discovery', order: 0, probability: 10 },
      { name: 'Scoping', order: 1, probability: 30 },
      { name: 'Proposal sent', order: 2, probability: 55 },
      { name: 'Negotiation', order: 3, probability: 75 },
      { name: 'Won', order: 4, probability: 100, isWon: true },
      { name: 'Lost', order: 5, probability: 0, isLost: true },
    ],
  },
  modules: [
    {
      name: 'engagement',
      label: 'Engagement',
      pluralLabel: 'Engagements',
      fields: [
        { name: 'scope_summary', label: 'Scope summary', type: 'textarea' },
        { name: 'start_date', label: 'Start date', type: 'date', required: true },
        { name: 'end_date', label: 'End date', type: 'date' },
        { name: 'day_rate', label: 'Day rate', type: 'number' },
        { name: 'delivery_owner', label: 'Delivery owner', type: 'text' },
      ],
    },
  ],
  reports: [
    {
      name: 'Pipeline by stage',
      entity: 'deals',
      description: 'Open value by stage, the first question every services owner asks.',
      groupBy: 'stage',
      metric: 'sum(amount)',
    },
    {
      name: 'Engagements ending this quarter',
      entity: 'custom',
      description: 'Renewal risk: engagements whose end date falls inside the quarter.',
      groupBy: 'end_date',
      metric: 'count',
    },
  ],
};

const PRODUCT_TEMPLATE: SetupTemplate = {
  id: 'product',
  name: 'Product business',
  nameAr: 'شركة منتجات',
  description: 'Distribution, retail or manufacturing sold as orders and volume.',
  fits: 'You sell quantities of things, with margins and repeat orders.',
  pipeline: {
    name: 'Product sales pipeline',
    currency: 'SAR',
    stages: [
      { name: 'Qualification', order: 0, probability: 15 },
      { name: 'Sample / trial', order: 1, probability: 35 },
      { name: 'Quotation', order: 2, probability: 60 },
      { name: 'Purchase order', order: 3, probability: 85 },
      { name: 'Won', order: 4, probability: 100, isWon: true },
      { name: 'Lost', order: 5, probability: 0, isLost: true },
    ],
  },
  modules: [
    {
      name: 'sku_request',
      label: 'SKU request',
      pluralLabel: 'SKU requests',
      fields: [
        { name: 'sku', label: 'SKU', type: 'text', required: true },
        { name: 'quantity', label: 'Quantity', type: 'number', required: true },
        { name: 'target_price', label: 'Target price', type: 'number' },
        { name: 'delivery_window', label: 'Delivery window', type: 'date' },
      ],
    },
  ],
  reports: [
    {
      name: 'Won value by month',
      entity: 'deals',
      description: 'Booked revenue by month, for the monthly review.',
      groupBy: 'closeDate',
      metric: 'sum(amount)',
    },
    {
      name: 'Open quotes by product',
      entity: 'quotes',
      description: 'Quotes still open, grouped by product, to spot slow lines.',
      groupBy: 'product',
      metric: 'count',
    },
  ],
};

const REGULATED_TEMPLATE: SetupTemplate = {
  id: 'regulated',
  name: 'Regulated business',
  nameAr: 'شركة خاضعة للتنظيم',
  description: 'Banking, insurance, healthcare or government supply, where the deal has to survive an audit.',
  fits: 'Every deal needs a compliance trail before it can be signed.',
  pipeline: {
    name: 'Regulated sales pipeline',
    currency: 'SAR',
    stages: [
      { name: 'Intake', order: 0, probability: 10 },
      { name: 'Due diligence', order: 1, probability: 25 },
      { name: 'Compliance review', order: 2, probability: 45 },
      { name: 'Committee approval', order: 3, probability: 70 },
      { name: 'Contracting', order: 4, probability: 90 },
      { name: 'Won', order: 5, probability: 100, isWon: true },
      { name: 'Lost', order: 6, probability: 0, isLost: true },
    ],
  },
  modules: [
    {
      name: 'compliance_review',
      label: 'Compliance review',
      pluralLabel: 'Compliance reviews',
      fields: [
        { name: 'review_type', label: 'Review type', type: 'select', required: true, options: ['KYC', 'AML', 'Data protection', 'Procurement'] },
        { name: 'submitted_at', label: 'Submitted at', type: 'date', required: true },
        { name: 'reviewer', label: 'Reviewer', type: 'text' },
        { name: 'outcome', label: 'Outcome', type: 'select', options: ['Pending', 'Cleared', 'Conditional', 'Rejected'] },
        { name: 'evidence_link', label: 'Evidence link', type: 'text' },
      ],
    },
  ],
  reports: [
    {
      name: 'Deals awaiting compliance',
      entity: 'deals',
      description: 'Deals sitting in a review stage, the number a risk officer asks for.',
      groupBy: 'stage',
      metric: 'count',
    },
    {
      name: 'Audit trail by deal',
      entity: 'activities',
      description: 'Activity and field history per deal, for the examiner.',
      groupBy: 'deal',
      metric: 'count',
    },
  ],
};

export const SETUP_TEMPLATES: SetupTemplate[] = [
  SERVICES_TEMPLATE,
  PRODUCT_TEMPLATE,
  REGULATED_TEMPLATE,
];

export function getSetupTemplate(id: string): SetupTemplate | undefined {
  return SETUP_TEMPLATES.find((t) => t.id === id);
}

/** What a template will create, in the words the setup screen shows before applying. */
export function describeTemplate(template: SetupTemplate): string[] {
  return [
    `Pipeline "${template.pipeline.name}" with ${template.pipeline.stages.length} stages`,
    ...template.modules.map(
      (m) => `${m.pluralLabel} record type with ${m.fields.length} fields`
    ),
    ...template.reports.map((r) => `Report "${r.name}"`),
  ];
}
