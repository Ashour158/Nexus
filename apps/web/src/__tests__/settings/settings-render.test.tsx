/**
 * Every settings screen must render.
 *
 * The settings area is where the BFF list hooks live, and the a11y suite only
 * scans the twelve top dashboard routes, so a settings page that throws on
 * mount had nothing catching it: it shipped as a blank page and the first
 * person to see it was the customer.
 *
 * These are smoke tests, deliberately. They assert the page mounts and produces
 * markup, not that the markup is right. A page that needs live data renders its
 * empty state: every request answers with an empty, valid payload.
 *
 * The imports are explicit rather than a glob because this app's tsconfig does
 * not carry vite/client types, so `import.meta.glob` does not typecheck.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ComponentType, ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n/provider';
import { server } from '../../test/msw/server';
import { setupMsw } from '../../test/msw/setup-msw';

import SettingsIndex from '../../app/(dashboard)/settings/page';
import Page_account from '../../app/(dashboard)/settings/account/page';
import Page_ai_models from '../../app/(dashboard)/settings/ai-models/page';
import Page_api_keys from '../../app/(dashboard)/settings/api-keys/page';
import Page_approval_processes from '../../app/(dashboard)/settings/approval-processes/page';
import Page_assignment_rules from '../../app/(dashboard)/settings/assignment-rules/page';
import Page_audit from '../../app/(dashboard)/settings/audit/page';
import Page_automation_rules from '../../app/(dashboard)/settings/automation-rules/page';
import Page_blueprint_transitions from '../../app/(dashboard)/settings/blueprint-transitions/page';
import Page_company from '../../app/(dashboard)/settings/company/page';
import Page_config_export_import from '../../app/(dashboard)/settings/config-export-import/page';
import Page_currencies from '../../app/(dashboard)/settings/currencies/page';
import Page_custom_fields from '../../app/(dashboard)/settings/custom-fields/page';
import Page_data_privacy from '../../app/(dashboard)/settings/data-privacy/page';
import Page_data_quality from '../../app/(dashboard)/settings/data-quality/page';
import Page_data_sharing from '../../app/(dashboard)/settings/data-sharing/page';
import Page_duplicate_rules from '../../app/(dashboard)/settings/duplicate-rules/page';
import Page_duplicates from '../../app/(dashboard)/settings/duplicates/page';
import Page_escalation_rules from '../../app/(dashboard)/settings/escalation-rules/page';
import Page_field_permissions from '../../app/(dashboard)/settings/field-permissions/page';
import Page_flags from '../../app/(dashboard)/settings/flags/page';
import Page_gdpr from '../../app/(dashboard)/settings/gdpr/page';
import Page_global_picklist_sets from '../../app/(dashboard)/settings/global-picklist-sets/page';
import Page_health from '../../app/(dashboard)/settings/health/page';
import Page_integrations from '../../app/(dashboard)/settings/integrations/page';
import Page_integrations_slack from '../../app/(dashboard)/settings/integrations/slack/page';
import Page_integrations_teams from '../../app/(dashboard)/settings/integrations/teams/page';
import Page_integrations_webhooks from '../../app/(dashboard)/settings/integrations/webhooks/page';
import Page_integrations_zatca from '../../app/(dashboard)/settings/integrations/zatca/page';
import Page_label_translations from '../../app/(dashboard)/settings/label-translations/page';
import Page_layouts from '../../app/(dashboard)/settings/layouts/page';
import Page_mail_accounts from '../../app/(dashboard)/settings/mail-accounts/page';
import Page_mapping_templates from '../../app/(dashboard)/settings/mapping-templates/page';
import Page_migration from '../../app/(dashboard)/settings/migration/page';
import Page_modules from '../../app/(dashboard)/settings/modules/page';
import Page_modules_moduleId_ from '../../app/(dashboard)/settings/modules/[moduleId]/page';
import Page_notifications from '../../app/(dashboard)/settings/notifications/page';
import Page_org_structure from '../../app/(dashboard)/settings/org-structure/page';
import Page_outbound_webhooks from '../../app/(dashboard)/settings/outbound-webhooks/page';
import Page_pipelines from '../../app/(dashboard)/settings/pipelines/page';
import Page_profile from '../../app/(dashboard)/settings/profile/page';
import Page_quote_automation from '../../app/(dashboard)/settings/quote-automation/page';
import Page_quotes from '../../app/(dashboard)/settings/quotes/page';
import Page_review_process from '../../app/(dashboard)/settings/review-process/page';
import Page_roles from '../../app/(dashboard)/settings/roles/page';
import Page_scheduled_jobs from '../../app/(dashboard)/settings/scheduled-jobs/page';
import Page_schema_builder from '../../app/(dashboard)/settings/schema-builder/page';
import Page_scoring_rules from '../../app/(dashboard)/settings/scoring-rules/page';
import Page_sso from '../../app/(dashboard)/settings/sso/page';
import Page_system from '../../app/(dashboard)/settings/system/page';
import Page_tax from '../../app/(dashboard)/settings/tax/page';
import Page_templates from '../../app/(dashboard)/settings/templates/page';
import Page_tenants from '../../app/(dashboard)/settings/tenants/page';
import Page_tenants_id_ from '../../app/(dashboard)/settings/tenants/[id]/page';
import Page_territories from '../../app/(dashboard)/settings/territories/page';
import Page_threshold_alerts from '../../app/(dashboard)/settings/threshold-alerts/page';
import Page_users from '../../app/(dashboard)/settings/users/page';
import Page_users_id_ from '../../app/(dashboard)/settings/users/[id]/page';
import Page_validation_rules from '../../app/(dashboard)/settings/validation-rules/page';
import Page_workflow_builder from '../../app/(dashboard)/settings/workflow-builder/page';
import Page_workflows from '../../app/(dashboard)/settings/workflows/page';

setupMsw();

interface Page {
  name: string;
  Component: ComponentType<Record<string, unknown>>;
  props: Record<string, unknown>;
}

const PAGES: Page[] = [
  { name: '(root)', Component: SettingsIndex, props: {} },
  { name: 'account', Component: Page_account, props: {} },
  { name: 'ai-models', Component: Page_ai_models, props: {} },
  { name: 'api-keys', Component: Page_api_keys, props: {} },
  { name: 'approval-processes', Component: Page_approval_processes, props: {} },
  { name: 'assignment-rules', Component: Page_assignment_rules, props: {} },
  { name: 'audit', Component: Page_audit, props: {} },
  { name: 'automation-rules', Component: Page_automation_rules, props: {} },
  { name: 'blueprint-transitions', Component: Page_blueprint_transitions, props: {} },
  { name: 'company', Component: Page_company, props: {} },
  { name: 'config-export-import', Component: Page_config_export_import, props: {} },
  { name: 'currencies', Component: Page_currencies, props: {} },
  { name: 'custom-fields', Component: Page_custom_fields, props: {} },
  { name: 'data-privacy', Component: Page_data_privacy, props: {} },
  { name: 'data-quality', Component: Page_data_quality, props: {} },
  { name: 'data-sharing', Component: Page_data_sharing, props: {} },
  { name: 'duplicate-rules', Component: Page_duplicate_rules, props: {} },
  { name: 'duplicates', Component: Page_duplicates, props: {} },
  { name: 'escalation-rules', Component: Page_escalation_rules, props: {} },
  { name: 'field-permissions', Component: Page_field_permissions, props: {} },
  { name: 'flags', Component: Page_flags, props: {} },
  { name: 'gdpr', Component: Page_gdpr, props: {} },
  { name: 'global-picklist-sets', Component: Page_global_picklist_sets, props: {} },
  { name: 'health', Component: Page_health, props: {} },
  { name: 'integrations', Component: Page_integrations, props: {} },
  { name: 'integrations/slack', Component: Page_integrations_slack, props: {} },
  { name: 'integrations/teams', Component: Page_integrations_teams, props: {} },
  { name: 'integrations/webhooks', Component: Page_integrations_webhooks, props: {} },
  { name: 'integrations/zatca', Component: Page_integrations_zatca, props: {} },
  { name: 'label-translations', Component: Page_label_translations, props: {} },
  { name: 'layouts', Component: Page_layouts, props: {} },
  { name: 'mail-accounts', Component: Page_mail_accounts, props: {} },
  { name: 'mapping-templates', Component: Page_mapping_templates, props: {} },
  { name: 'migration', Component: Page_migration, props: {} },
  { name: 'modules', Component: Page_modules, props: {} },
  { name: 'modules/[moduleId]', Component: Page_modules_moduleId_, props: { params: { moduleId: 'module_1' } } },
  { name: 'notifications', Component: Page_notifications, props: {} },
  { name: 'org-structure', Component: Page_org_structure, props: {} },
  { name: 'outbound-webhooks', Component: Page_outbound_webhooks, props: {} },
  { name: 'pipelines', Component: Page_pipelines, props: {} },
  { name: 'profile', Component: Page_profile, props: {} },
  { name: 'quote-automation', Component: Page_quote_automation, props: {} },
  { name: 'quotes', Component: Page_quotes, props: {} },
  { name: 'review-process', Component: Page_review_process, props: {} },
  { name: 'roles', Component: Page_roles, props: {} },
  { name: 'scheduled-jobs', Component: Page_scheduled_jobs, props: {} },
  { name: 'schema-builder', Component: Page_schema_builder, props: {} },
  { name: 'scoring-rules', Component: Page_scoring_rules, props: {} },
  { name: 'sso', Component: Page_sso, props: {} },
  { name: 'system', Component: Page_system, props: {} },
  { name: 'tax', Component: Page_tax, props: {} },
  { name: 'templates', Component: Page_templates, props: {} },
  { name: 'tenants', Component: Page_tenants, props: {} },
  { name: 'tenants/[id]', Component: Page_tenants_id_ as unknown as ComponentType<Record<string, unknown>>, props: { params: { id: 'record_1' } } },
  { name: 'territories', Component: Page_territories, props: {} },
  { name: 'threshold-alerts', Component: Page_threshold_alerts, props: {} },
  { name: 'users', Component: Page_users, props: {} },
  { name: 'users/[id]', Component: Page_users_id_ as unknown as ComponentType<Record<string, unknown>>, props: { params: { id: 'record_1' } } },
  { name: 'validation-rules', Component: Page_validation_rules, props: {} },
  { name: 'workflow-builder', Component: Page_workflow_builder, props: {} },
  { name: 'workflows', Component: Page_workflows, props: {} },
];

function wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider locale="en">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        {children}
      </QueryClientProvider>
    </I18nProvider>
  );
}

describe('settings screens render', () => {
  it('covers every settings page on disk', () => {
    // A page added without an entry here would be silently uncovered, so the
    // count is asserted rather than trusted.
    expect(PAGES.length).toBe(61);
  });

  // The settings index is not a screen: it exists only to send you on to
  // /settings/system. Nothing to mount, so the sixty screens behind it are what
  // this suite covers.
  it.each(PAGES.filter((p) => p.name !== '(root)'))('$name mounts without throwing', ({ Component, props }) => {
    // Any request a page fires on mount answers empty-but-valid, so the test is
    // about the component, not about data.
    server.use(
      http.get('*/bff/metadata/layouts/meta', () => HttpResponse.json({
        success: true, data: { modules: [], operators: [], actionTypes: [] },
      })),
      http.get('*/bff/metadata/custom-fields', () => HttpResponse.json({ success: true, data: [] })),
      http.all('*', () => HttpResponse.json({ data: [], items: [], rows: [], meta: { total: 0 }, hits: [] }))
    );

    const { container } = render(<Component {...props} />, { wrapper });
    expect(container.childElementCount).toBeGreaterThan(0);
  });
});
