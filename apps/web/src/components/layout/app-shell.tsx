'use client';

import { salesPageAllowed } from '@/config/sales-page-access';
import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { RecordWorkspace } from './record-tabs';
import { NavigationLocale } from './navigation-locale';
import { usePathname } from 'next/navigation';
import { useAuthStore } from '@/stores/auth.store';
import { Sidebar } from './sidebar';
import { CommandPalette } from './command-palette';
import { MobileNav } from './mobile-nav';
import { cn } from '@/lib/cn';
import { useUiStore } from '@/stores/ui.store';
import { SkipLink } from '@/components/ui/skip-link';
import '@/styles/navigation.css';

export interface AppShellProps {
  children: ReactNode;
  locale?: string;
  /** Extra classes applied to the scrollable `<main>` content area. */
  className?: string;
}

export function AppShell({ children, className, locale = 'en' }: AppShellProps): ReactElement {
  const pathname = usePathname();
  const allowed = useAuthStore(s => salesPageAllowed(pathname ?? '/', s.roles ?? [], s.isAdmin(), s.hasPermission));
  const moduleName = pathname?.split('/')[1];
  const identity = useAuthStore((s) => [s.tenantId, s.userId].join('/'));
  const collapsed = useUiStore((s) => s.sidebarCollapsed);
  const mobileOpen = useUiStore((s) => s.sidebarOpenOnMobile);
  const setMobileOpen = useUiStore((s) => s.setSidebarOpenOnMobile);
  const toggle = useUiStore((s) => s.toggleSidebar);
  const [mobile, setMobile] = useState(false);
  const [search, setSearch] = useState(false);
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)');
    const sync = () => {
      setMobile(media.matches);
      if (!media.matches) setMobileOpen(false);
    };
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [setMobileOpen]);

  useEffect(() => {
    setMobileOpen(false);
    setSearch(false);
  }, [pathname, setMobileOpen]);

  useEffect(() => {
    if (content.current) content.current.inert = mobileOpen;
  }, [mobileOpen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (document.querySelector('[aria-modal="true"]:not([aria-hidden="true"])')) return;
      const key = event.key.toLowerCase();
      if (key === 'k') {
        event.preventDefault();
        setSearch(true);
      } else if (key === 'b' && !(event.target as HTMLElement)?.isContentEditable) {
        event.preventDefault();
        if (mobile) setMobileOpen(!mobileOpen);
        else toggle();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobile, mobileOpen, setMobileOpen, toggle]);

  const openSearch = () => setSearch(true);
  const closeSearch = useCallback(() => setSearch(false), []);

  return (
    <NavigationLocale.Provider value={locale}>
      <SkipLink />
      <div
        className="crm-shell min-h-screen bg-background text-sm text-on-surface"
        data-module={moduleName}
        data-collapsed={collapsed}
      >
        <Sidebar onSearch={openSearch} />
        <div ref={content} className="crm-content flex min-h-screen min-w-0 flex-col">
          <RecordWorkspace key={identity}>
            <main id="main-content" tabIndex={-1} className={cn('crm-page min-w-0 flex-1 p-3 pb-24 md:p-4', className)}>
              {allowed ? children : (
                <section role="status" className="mx-auto mt-12 max-w-xl rounded-lg border border-outline-variant bg-surface p-6">
                  <h1 className="text-lg font-semibold">{locale === 'ar' ? 'ليست لديك صلاحية الوصول إلى هذه الصفحة' : 'You do not have access to this page'}</h1>
                  <p className="mt-2 text-sm text-on-surface-variant">{locale === 'ar' ? 'اطلب من مسؤول مساحة العمل مراجعة صلاحياتك.' : 'Ask your workspace administrator to review your permissions.'}</p>
                </section>
              )}
            </main>
          </RecordWorkspace>
          {mobile && <MobileNav onSearch={openSearch} />}
        </div>
        {search && <CommandPalette open onClose={closeSearch} />}
      </div>
    </NavigationLocale.Provider>
  );
}
