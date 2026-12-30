'use client';

import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { BASE_URLS, apiClients } from '@/lib/api-client';
import { mayListFields } from '@/lib/dataset-access';
import { useAuthStore } from '@/stores/auth.store';
import type {
  BiDashboard,
  BiReport,
  BiReportSchedule,
  BiWidget,
  ChartType,
  Dataset,
  DrillDownSpec,
  ExportFormat,
  FieldCatalog,
  QueryResult,
  ReportSpec,
} from '@/lib/bi-types';

const analytics = apiClients.analytics;
const bi = apiClients.bi;

// ---------------------------------------------------------------------------
// Flexible query engine (analytics-service)
// ---------------------------------------------------------------------------

export function useBiActor() {
  return useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
}

export function useFieldCatalog(dataset: Dataset) {
  const actor = useBiActor();
  const enabled = useAuthStore(s => mayListFields(dataset, s.roles, s.hasPermission));
  return useQuery<FieldCatalog>({
    retry: false,
    enabled,
    queryKey: ['analytics', 'fields', dataset, actor],
    queryFn: () => analytics.get<FieldCatalog>('/query/fields', { params: { dataset } }),
    staleTime: 5 * 60_000,
  });
}

export function runQuery(spec: ReportSpec): Promise<QueryResult> {
  return analytics.post<QueryResult>('/query', spec);
}

/** Detail rows behind one aggregated chart point. */
export function runDrillDown(spec: DrillDownSpec): Promise<QueryResult> {
  return analytics.post<QueryResult>('/query/drilldown', spec);
}

/**
 * Field catalogs for several datasets at once — used by the join picker so
 * joined datasets' fields can appear (dotted) in the builder dropdowns.
 */
export function useFieldCatalogs(datasets: Dataset[]) {
  const actor = useBiActor();
  const roles = useAuthStore(s => s.roles);
  const can = useAuthStore(s => s.hasPermission);
  return useQueries({
    queries: datasets.map((dataset) => ({
      enabled: mayListFields(dataset, roles, can),
      retry: false,
      queryKey: ['analytics', 'fields', dataset, actor],
      queryFn: () => analytics.get<FieldCatalog>('/query/fields', { params: { dataset } }),
      staleTime: 5 * 60_000,
    })),
  });
}

/** Live-preview query. Disabled until `enabled` is true (e.g. spec is valid). */
export function useQueryPreview(spec: ReportSpec | null, enabled: boolean) {
  const actor = useBiActor();
  return useQuery<QueryResult>({
    queryKey: ['analytics', 'query', spec, actor],
    queryFn: () => runQuery(spec as ReportSpec),
    enabled: enabled && spec != null,
    retry: false,
  });
}

// ---------------------------------------------------------------------------
// Dashboards (reporting-service)
export function widgetOrder(widgets: BiWidget[]) {
  return widgets.map(({ id, updatedAt }, sortOrder) => ({ id, sortOrder, updatedAt }));
}

export function readDashboard(dashboard: BiDashboard & { isShared?: boolean }): BiDashboard {
  return {
    ...dashboard,
    shared: dashboard.isShared ?? dashboard.shared ?? false,
    // A missing grain predates the selector. Explicit event-history choices survive.
    widgets: [...(dashboard.widgets ?? [])]
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map(widget => widget.spec?.dataset === 'deals' && widget.spec.perRecord === undefined
      ? { ...widget, spec: { ...widget.spec, perRecord: true } }
      : widget),
  };
}
// ---------------------------------------------------------------------------

export function useDashboards() {
  const actor = useBiActor();
  return useQuery<BiDashboard[]>({
    queryKey: ['bi', 'dashboards', actor],
    queryFn: () => bi.get<BiDashboard[]>('/dashboards').then(rows => rows.map(readDashboard)),
  });
}

export function useDashboard(id: string | undefined) {
  const actor = useBiActor();
  return useQuery<BiDashboard>({
    queryKey: ['bi', 'dashboard', id, actor],
    queryFn: () => bi.get<BiDashboard>(`/dashboards/${id}`).then(readDashboard),
    enabled: Boolean(id),
  });
}

export function useCreateDashboard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; description?: string; shared?: boolean }) =>
      bi.post<BiDashboard>('/dashboards', { name: input.name, description: input.description, isShared: input.shared }).then(readDashboard),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] }),
  });
}

export function useUpdateDashboard(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Pick<BiDashboard, 'name' | 'description' | 'shared' | 'scheduleCron'>>) =>
      bi.patch<BiDashboard>(`/dashboards/${id}`, { name: patch.name, description: patch.description, isShared: patch.shared, scheduleCron: patch.scheduleCron }).then(readDashboard),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['bi', 'dashboard', id] });
      qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] });
    },
  });
}

export function useDeleteDashboard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => bi.delete<{ deleted: boolean }>(`/dashboards/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] }),
  });
}

// ---- Widgets ----

export function useAddWidget(dashboardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { title: string; chartType: ChartType; spec: ReportSpec; sortOrder: number }) =>
      bi.post<BiWidget>(`/dashboards/${dashboardId}/widgets`, input),
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['bi', 'dashboard', dashboardId] }),
      qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] }),
    ]),
  });
}

export function useUpdateWidget(dashboardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      widgetId,
      patch,
    }: {
      widgetId: string;
      patch: Partial<Pick<BiWidget, 'title' | 'chartType' | 'spec' | 'position' | 'updatedAt'>>;
    }) => bi.patch<BiWidget>(`/dashboards/${dashboardId}/widgets/${widgetId}`, patch),
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['bi', 'dashboard', dashboardId] }),
      qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] }),
    ]),
  });
}

export function useDeleteWidget(dashboardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (widgetId: string) =>
      bi.delete<{ deleted: boolean }>(`/dashboards/${dashboardId}/widgets/${widgetId}`),
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['bi', 'dashboard', dashboardId] }),
      qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] }),
    ]),
  });
}

export function useReorderWidgets(dashboardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (widgets: BiWidget[]) =>
      bi.put<void>(`/dashboards/${dashboardId}/widgets/reorder`, { order: widgetOrder(widgets) }),
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['bi', 'dashboard', dashboardId] }),
      qc.invalidateQueries({ queryKey: ['bi', 'dashboards'] }),
    ]),
  });
}

// ---------------------------------------------------------------------------
// Reports (reporting-service)
// ---------------------------------------------------------------------------

export function useReports() {
  const actor = useBiActor();
  return useQuery<BiReport[]>({
    queryKey: ['bi', 'reports', actor],
    queryFn: () => bi.get<BiReport[]>('/reports'),
  });
}

export function useCreateReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; description?: string; spec: ReportSpec }) =>
      bi.post<BiReport>('/reports', input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'reports'] }),
  });
}

export function useDeleteReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => bi.delete<{ deleted: boolean }>(`/reports/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'reports'] }),
  });
}

export function runAdHocReport(spec: ReportSpec): Promise<QueryResult> {
  return bi.post<QueryResult>('/reports/run', { spec });
}

// ---------------------------------------------------------------------------
// Report schedules (recurring email delivery) + real file export
// ---------------------------------------------------------------------------

export function useReportSchedules(reportId: string | undefined) {
  const actor = useBiActor();
  return useQuery<BiReportSchedule[]>({
    queryKey: ['bi', 'schedules', reportId, actor],
    queryFn: () => bi.get<BiReportSchedule[]>(`/reports/${reportId}/schedules`),
    enabled: Boolean(reportId),
  });
}

export function useCreateReportSchedule(reportId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { cron: string; recipients: string[]; format?: string; subject?: string }) =>
      bi.post<BiReportSchedule>(`/reports/${reportId}/schedules`, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'schedules', reportId] }),
  });
}

export function useToggleReportSchedule(reportId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ scheduleId, isActive }: { scheduleId: string; isActive: boolean }) =>
      bi.patch<BiReportSchedule>(`/schedules/${scheduleId}`, { isActive }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'schedules', reportId] }),
  });
}

export function useDeleteReportSchedule(reportId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scheduleId: string) => bi.delete<{ deleted: boolean }>(`/schedules/${scheduleId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bi', 'schedules', reportId] }),
  });
}

/**
 * Download a saved report as a real file (csv / xlsx / pdf). Binary-safe:
 * fetches the bytes with the auth header and triggers a browser download —
 * window.open cannot carry the Authorization header.
 */
export async function downloadReportExport(
  reportId: string,
  format: ExportFormat,
  reportName: string,
  resource: 'reports' | 'dashboards' = 'reports'
): Promise<void> {
  const token = useAuthStore.getState().accessToken;
  const res = await fetch(`${BASE_URLS.bi}/${resource}/${reportId}/export?format=${format}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!res.ok) {
    let message = `Export failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      message = body.error?.message ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  if (token !== useAuthStore.getState().accessToken) throw new Error('Session changed. Retry export.');
  if (format === 'xlsx' && !blob.type.includes('spreadsheetml.sheet')) throw new Error('Invalid workbook response.');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${reportName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'report'}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
