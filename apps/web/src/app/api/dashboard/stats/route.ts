import { NextRequest, NextResponse } from 'next/server';
import { DEV_PREVIEW_ENABLED, getDevPreviewState } from '@/lib/server/dev-preview-data';

function toNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization') ?? '';
  const tenantId = req.headers.get('x-tenant-id') ?? '';

  if (DEV_PREVIEW_ENABLED) {
    const state = getDevPreviewState();
    const openDeals = state.deals.filter((deal) => deal.status === 'OPEN');
    const wonDeals = state.deals.filter((deal) => deal.status === 'WON');
    const pipeline = openDeals.reduce((sum, deal) => sum + toNum(deal.amount), 0);
    const totalRevenue = wonDeals.reduce((sum, deal) => sum + toNum(deal.amount), 0);
    const byStageMap = new Map<string, { name: string; value: number; count: number }>();

    for (const deal of openDeals) {
      const stageName =
        typeof deal.stage === 'object' && deal.stage !== null && 'name' in deal.stage
          ? String((deal.stage as { name: unknown }).name)
          : 'Unknown';
      const existing = byStageMap.get(stageName);
      byStageMap.set(stageName, {
        name: stageName,
        value: (existing?.value ?? 0) + toNum(deal.amount),
        count: (existing?.count ?? 0) + 1,
      });
    }

    return NextResponse.json({
      tenantId: tenantId || 'default',
      pipeline,
      totalRevenue,
      dealsOpen: openDeals.length,
      dealsWon: wonDeals.length,
      dealsWonThisMonth: wonDeals.length,
      revenueThisMonth: totalRevenue,
      contacts: state.contacts.length,
      newContactsThisWeek: state.contacts.filter(
        (contact) => Date.now() - new Date(String(contact.createdAt)).getTime() < 7 * 86400000
      ).length,
      activitiesToday: state.activities.filter(
        (activity) =>
          activity.createdAt && new Date(String(activity.createdAt)).toDateString() === new Date().toDateString()
      ).length,
      overdueActivities: state.activities.filter(
        (activity) =>
          activity.dueDate &&
          new Date(String(activity.dueDate)).getTime() < Date.now() &&
          activity.status !== 'COMPLETED'
      ).length,
      winRate: state.deals.length ? Number(((wonDeals.length / state.deals.length) * 100).toFixed(1)) : 0,
      avgDealSize: wonDeals.length ? Math.round(totalRevenue / wonDeals.length) : 0,
      monthlyTarget: null,
      pipelineByStage: Array.from(byStageMap.values()),
      revenueByMonth: [
        { month: 'Jan', revenue: 82000 },
        { month: 'Feb', revenue: 138000 },
        { month: 'Mar', revenue: 221000 },
        { month: 'Apr', revenue: 298000 },
        { month: 'May', revenue: totalRevenue },
      ],
      deltas: { revenue: 0, winRate: 0, activeDeals: 0, avgDealSize: 0 },
      degraded: false,
      degradedReasons: [],
    });
  }

  try {
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = auth;
    if (tenantId) headers['x-tenant-id'] = tenantId;

    const crmUrl = process.env.CRM_SERVICE_URL?.replace(/\/api\/v1\/?$/, '');
    const currency = req.nextUrl.searchParams.get('currency');
    const query = currency ? '?currency=' + encodeURIComponent(currency) : '';
    const planningUrl = process.env.PLANNING_SERVICE_URL;

    const [summaryRes, quotaRes] = await Promise.allSettled([
      fetch(`${crmUrl}/api/v1/deals/executive-summary${query}`, { headers, cache: 'no-store' }),
      planningUrl
        ? fetch(`${planningUrl}/api/v1/quotas`, { headers, cache: 'no-store' })
        : Promise.resolve(null),
    ]);

    if (summaryRes.status !== 'fulfilled' || !summaryRes.value.ok) {
      const status = summaryRes.status === 'fulfilled' ? summaryRes.value.status : 502;
      return NextResponse.json(
        {
          error: `Executive summary unavailable from crm-service (status ${status})`,
          degraded: true,
        },
        { status: status >= 400 && status < 500 ? status : 502 }
      );
    }

    const summaryBody = await summaryRes.value.json();
    const summary = summaryBody?.data ?? summaryBody;

    // Resolve real monthly quota target from planning-service when configured;
    // never fabricate a synthetic `revenue * 1.05` target.
    let monthlyTarget: number | null = null;
    const degradedReasons: string[] = [];
    if (quotaRes.status === 'fulfilled' && quotaRes.value && quotaRes.value.ok) {
      const qBody = await quotaRes.value.json().catch(() => null);
      const plans = Array.isArray(qBody?.data) ? qBody.data : [];
      const activePlan = plans.find((p: any) => p?.isActive && summary.currency && p.currency === summary.currency);
      if (activePlan) {
        const annualOrQuarterTotal = Array.isArray(activePlan.targets)
          ? activePlan.targets.reduce((sum: number, t: any) => sum + toNum(t?.targetValue), 0)
          : toNum(activePlan.totalTarget ?? activePlan.targetValue);
        if (annualOrQuarterTotal > 0) {
          const months = activePlan.quarter ? 3 : 12;
          monthlyTarget = Math.round(annualOrQuarterTotal / months);
        }
      }
    } else if (planningUrl) {
      degradedReasons.push('quota targets unavailable from planning-service');
    }

    return NextResponse.json({
      ...summary,
      monthlyTarget,
      degraded: degradedReasons.length > 0,
      degradedReasons,
    });
  } catch (err) {
    console.error('[dashboard/stats]', err);
    return NextResponse.json({ error: 'Failed to load executive summary', degraded: true }, { status: 502 });
  }
}
