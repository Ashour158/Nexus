'use client';
import { ServiceWorkspace } from '@/components/layout/service-workspace';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  BriefcaseBusiness, Building2, ChartNoAxesColumn, ChevronRight, Columns3,
  Files, Inbox, LayoutGrid, PanelLeftClose, PanelLeftOpen, PanelsTopLeft,
  Search, Settings2, SquareCheckBig, Target, Users, X, type LucideIcon,
} from 'lucide-react';
import { workspaceTerms } from '@/lib/workspace-terms';
import { useAuthStore } from '@/stores/auth.store';
import { NexusMark } from '@/components/ui/nexus-mark';
import { NotificationBell } from '@/components/notifications/notification-bell';
import { QuickCreateFab } from '@/components/quick-create-fab';
import { useUiStore } from '@/stores/ui.store';
import { useNavLabel } from './navigation-locale';
import { ModuleDirectory } from './module-directory';
import { moduleAccess, navigationVisible } from '@/config/navigation-visibility';
import { assigned, workspaces } from '@/components/dashboard/workspace-model';
import { AccountMenu } from './account-menu';

type Destination = [href: string, label: string, icon: LucideIcon];

// Frequent destinations stay in a fixed order. The directory exposes the full registry.
const primary: Destination[] = [
  ['/dashboard', 'Dashboard', PanelsTopLeft],
  ['/inbox', 'Inbox', Inbox],
  ['/tasks', 'My tasks', SquareCheckBig],
];
const salesLinks: Destination[] = [
  ['/leads', 'Leads', Target],
  ['/deals', 'Deals', BriefcaseBusiness],
  ['/pipeline', 'Pipeline', Columns3],
  ['/contacts', 'Contacts', Users],
  ['/accounts', 'Companies', Building2],
  ['/quotes', 'Quotes', Files],
];
const builders: Destination[] = [
  ['/analytics/dashboards', 'Dashboard builder', LayoutGrid],
  ['/analytics/reports/builder', 'Report builder', ChartNoAxesColumn],
];
const reports: Destination = ['/reports', 'Reports', ChartNoAxesColumn];
const settings: Destination = ['/settings', 'Settings', Settings2];

export function Sidebar({ onSearch }: { onSearch: () => void }) {
  const label = useNavLabel();
  const pathname = usePathname() ?? '/';
  const collapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggle = useUiStore((s) => s.toggleSidebar);
  const mobileOpen = useUiStore((s) => s.sidebarOpenOnMobile);
  const setMobileOpen = useUiStore((s) => s.setSidebarOpenOnMobile);
  const [modules, setModules] = useState(false);
  const [mac, setMac] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const tenantId = useAuthStore(s => s.tenantId);
  const canAnalyze = useAuthStore(s => s.hasPermission?.('analytics:read'));
  const userId = useAuthStore(s => s.userId);
  const [navigation, setNavigation] = useState<{ tenantId: string; userId: string; terms: Record<string, string>; flags: Record<string, boolean> }>();
  useEffect(() => {
    if (!tenantId || !userId) return;
    let controller: AbortController | undefined;
    const refresh = (change?: Event) => {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      const load = (url: string) => fetch(url, { signal, cache: 'no-store' })
        .then(r => r.ok ? r.json() : null).then(body => body?.data ?? {}).catch(() => ({}));
      void Promise.all([workspaceTerms(tenantId, userId, change), load('/bff/metadata/feature-flags/navigation')])
        .then(([terms, flags]) => { if (!signal.aborted) setNavigation({ tenantId, userId, terms, flags }); });
    };
    refresh();
    window.addEventListener('nexus-navigation', refresh);
    return () => { controller?.abort(); window.removeEventListener('nexus-navigation', refresh); };
  }, [tenantId, userId]);
  const current = navigation && navigation.tenantId === tenantId && navigation.userId === userId ? navigation : undefined;
  const terms = current?.terms ?? {};
  const names: Record<string, string> = {
    '/deals': terms.termDeals, '/quotes': terms.termQuotes, '/contacts': terms.termContacts,
    '/accounts': terms.termAccounts, '/leads': terms.termLeads, '/tickets': terms.termTickets,
  };

  const catalogAllowed = useAuthStore(s=>s.hasPermission?.('settings:read') || s.hasPermission?.('data:read'));
  const [custom, setCustom] = useState<Destination[]>([]);
  useEffect(() => {
    setCustom([]);
    if (!catalogAllowed || !tenantId || !userId) return;
    const controller = new AbortController();
    void fetch('/bff/metadata/custom-modules', { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(body => {
        const rows = body?.data ?? body;
        if (controller.signal.aborted || !Array.isArray(rows)) return;
        setCustom(rows.filter(row => row?.isActive !== false && typeof row?.apiName === 'string')
          .map(row => ['/modules/' + encodeURIComponent(row.apiName), row.pluralLabel || row.label || row.apiName, LayoutGrid]));
      }).catch(() => { /* Keep the static directory usable when metadata is offline. */ });
    return () => controller.abort();
  }, [tenantId, userId, catalogAllowed]);
  const roles = useAuthStore(s => s.roles);
  const can = useAuthStore(s => s.hasPermission);
  const admin = useAuthStore(s => s.isAdmin());
  const allowed = moduleAccess(roles ?? [], admin, can ?? (() => false));
  const visible = (href: string) => allowed(href) && navigationVisible(href, current?.flags);
  const role = assigned(roles ?? [])[0]!;
  const home = workspaces[role];
  const specialist = ['FINANCE', 'MARKETING', 'CUSTOMER_SUCCESS', 'ADMIN'].includes(role);
  const sales: Destination[] = specialist ? home.links
    .filter(([, path, permission]) => path !== '/tasks' && can?.(permission))
    .map(([title, path]) => [path, title, salesLinks.find(([url]) => url === path)?.[2] ?? LayoutGrid]) : salesLinks;
  const active = [...primary, ...sales, ...custom, reports, ...builders, settings].sort((a,b) => b[0].length - a[0].length).find(([href]) =>
    pathname === href || pathname.startsWith(href + '/')
  );
  const collapseLabel = label(collapsed ? 'Expand navigation' : 'Collapse navigation');

  useEffect(() => {
    setMac(/Mac|iPhone|iPad/.test(navigator.platform));
  }, []);

  useEffect(() => {
    if (!mobileOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeButton.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      requestAnimationFrame(() => previous?.focus({ preventScroll: true }));
    };
  }, [mobileOpen]);

  useEffect(() => setModules(false), [pathname]);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!mobileOpen) return;
    if (event.key === 'Escape' && !event.currentTarget.querySelector('[aria-expanded=true], [role=dialog], .rail-actions .absolute.z-50, .rail-actions form')) {
      setMobileOpen(false);
    }
    if (event.key !== 'Tab' || event.currentTarget.querySelector('[role=dialog]')) return;
    const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not(:disabled), a[href], input:not(:disabled), textarea, select'
    )).filter((node) => node.getClientRects().length);
    const first = nodes[0], last = nodes[nodes.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  function destination([href, title, Icon]: Destination) {
    if (!visible(href)) return null;
    const name = names[href] || label(title, href);
    return (
      <Link key={href} href={href} className="rail-link" title={name} aria-label={name}
        aria-current={active?.[0] === href ? 'page' : undefined} onClick={() => setMobileOpen(false)}>
        <Icon size={17} aria-hidden />
        <span className="rail-label">{name}</span>
      </Link>
    );
  }

  return (
    <>
      {mobileOpen && <div className="rail-cover" aria-hidden onClick={() => setMobileOpen(false)} />}
      <aside id="nexus-sidebar" className="crm-nav" data-open={mobileOpen}
        aria-label={label('Main sidebar')} onKeyDown={onKeyDown}>
        <div className="rail-brand">
          <Link href="/dashboard" aria-label="Nexus CRM" onClick={() => setMobileOpen(false)}>
            <NexusMark />
            <span className="rail-label">{terms.workspaceName || 'nexus'}</span>
          </Link>
          <button type="button" className="rail-toggle hidden md:flex" onClick={toggle}
            aria-label={collapseLabel} title={collapseLabel + ' (Ctrl+B)'}>
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
          <button type="button" ref={closeButton} className="rail-toggle flex md:hidden"
            onClick={() => setMobileOpen(false)} aria-label={label('Close sidebar')}><X size={19} /></button>
        </div>
        <button type="button" className="rail-link rail-search" onClick={onSearch} aria-label={label('Search Nexus')}
          title={label('Search Nexus') + (mac ? ' (⌘ K)' : ' (Ctrl+K)')} aria-haspopup="dialog">
          <Search size={16} aria-hidden />
          <span className="rail-label">{label('Search Nexus')}</span>
          <kbd className="rail-label" dir="ltr">{mac ? '⌘ K' : 'Ctrl K'}</kbd>
        </button>
        <nav aria-label={label('Primary navigation')} className="rail-list">
          {primary.filter(([path]) => path !== '/tasks' || !specialist || can?.('activities:read')).map(destination)}
          <h2>{specialist ? home.title : label('Sales')}</h2>
          {sales.map(destination)}
          <ServiceWorkspace />
          {custom.map(destination)}
          <h2>{label('Workspace')}</h2>
          {destination(reports)}
          {canAnalyze && builders.map(destination)}
          <button type="button" className="rail-link" title={label('All modules')}
            aria-label={label('All modules')} aria-haspopup="dialog" aria-expanded={modules}
            data-active={!active} onClick={() => setModules(true)}>
            <LayoutGrid size={17} aria-hidden />
            <span className="rail-label">{label('All modules')}</span>
            <ChevronRight size={14} className="rail-label ms-auto rtl:rotate-180" aria-hidden />
          </button>
        </nav>
        <div className="rail-actions">
          {destination(settings)}
          <div className="rail-quick"><QuickCreateFab /></div>
          <div className="rail-notifications"><NotificationBell /></div>
        </div>
        <AccountMenu />
      </aside>
      {modules && <ModuleDirectory names={names} visible={visible} onOpenChange={setModules} />}
    </>
  );
}
