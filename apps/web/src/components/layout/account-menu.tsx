'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ChevronsUpDown, HelpCircle, LogOut, Moon, Sparkles, Sun, User } from 'lucide-react';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';
import { useUiStore } from '@/stores/ui.store';
import { LocaleSwitcher } from '@/components/ui/locale-switcher';
import { FeedbackWidget } from '@/components/feedback-widget';
import { Avatar } from '@/components/ui/avatar';
import { HelpDrawer } from '@/components/help/help-drawer';
import { NavigationLocale, useNavLabel } from './navigation-locale';

export function AccountMenu() {
  const label = useNavLabel();
  const locale = useContext(NavigationLocale);
  const router = useRouter();
  const path = usePathname();
  const identity = useAuthStore((s) => s.displayName || s.email || label('User'));
  const email = useAuthStore((s) => s.email);
  const role = useAuthStore((s) => s.roles[0]);
  const tenantId = useAuthStore((s) => s.tenantId);
  const clearSession = useAuthStore((s) => s.clearSession);
  const setMobileOpen = useUiStore((s) => s.setSidebarOpenOnMobile);
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  const closeMenu = () => {
    setMenuOpen(false);
    setMobileOpen(false);
  };

  useEffect(() => {
    setHelpOpen(false);
    setMenuOpen(false);
  }, [path]);

  useEffect(() => {
    if (!menuOpen) return;
    function onClickAway(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || menuRef.current?.querySelector('[role=dialog]')) return;
      setMenuOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener('mousedown', onClickAway);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onClickAway);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const onLogout = () => {
    clearSession();
    // Clear the HttpOnly access-token cookie server-side (client JS cannot clear
    // it) as well as the JS-readable session flag (RR-H10). Fire-and-forget; the
    // redirect to /login happens regardless.
    void fetch('/api/auth/session', { method: 'DELETE' }).catch(() => {});
    document.cookie = 'nexus_session=;path=/;expires=Thu, 01 Jan 1970 00:00:00 GMT';
    setMenuOpen(false);
    router.push('/login');
  };

  return (
    <div className="rail-account" ref={menuRef}>
      <button type="button" className="rail-profile" ref={trigger} onClick={() => setMenuOpen(!menuOpen)}
        aria-expanded={menuOpen} aria-label={label('Account menu')} title={label('Account menu')}>
        <Avatar name={identity} size="md" />
        <span className="rail-label min-w-0 text-start">
          <span className="block truncate">{identity}</span>
          <span className="rail-role block truncate">
            {role ? role.replaceAll('_', ' ').toLowerCase() : email && email !== identity ? email : label('Profile')}
          </span>
        </span>
        <ChevronsUpDown className="rail-label ms-auto shrink-0" size={15} />
      </button>
      {menuOpen && (
        <div className="rail-popover" onBlur={(event) => {
          if (event.relatedTarget && !menuRef.current?.contains(event.relatedTarget as Node)) setMenuOpen(false);
        }}>
          <div className="border-b border-outline-variant px-3 py-2">
            <div className="truncate text-sm font-semibold">{identity}</div>
            <div className="truncate text-xs text-on-surface-variant">{email || tenantId}</div>
          </div>
          <Link className="rail-option" href="/settings/profile" onClick={closeMenu}>
            <User size={16} /> {label('Profile')}
          </Link>
          <Link className="rail-option" href="/whats-new" onClick={closeMenu}>
            <Sparkles size={16} /> {label("What's new")}
          </Link>
          <button className="rail-option" type="button" onClick={() => {
            setMenuOpen(false);
            trigger.current?.focus();
            setHelpOpen(true);
          }} aria-haspopup="dialog" aria-expanded={helpOpen}>
            <HelpCircle size={16} /> {label('Help and knowledge base')}
          </button>
          <div className="rail-preferences">
            <LocaleSwitcher currentLocale={locale} />
            <DarkModeToggle />
            <FeedbackWidget />
          </div>
          <button type="button" onClick={onLogout} className="rail-option border-t border-outline-variant text-error">
            <LogOut size={16} /> {label('Sign out')}
          </button>
        </div>
      )}
      <div className="text-on-surface">
        <HelpDrawer open={helpOpen} onClose={closeHelp} />
      </div>
    </div>
  );
}

export function DarkModeToggle() {
  const [isDark, setIsDark] = useState(false);
  const label = useNavLabel();

  useEffect(() => {
    // RR-H19: honor ONLY an explicit, previously-saved user choice. The removed
    // `prefers-color-scheme: dark` branch used to auto-activate dark mode for any
    // visitor whose OS prefers dark, forcing the broken mixed theme on load with
    // no user action. Dark mode now activates on explicit toggle only.
    if (localStorage.getItem('theme') === 'dark') {
      document.documentElement.classList.add('dark');
      setIsDark(true);
    }
  }, []);

  const toggle = () => {
    const next = !isDark;
    setIsDark(next);
    document.documentElement.classList.toggle('dark', next);
    localStorage.setItem('theme', next ? 'dark' : 'light');
  };

  return (
    <button
      type="button"
      onClick={toggle}
      className="rounded-lg p-2 text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-primary"
      title={label(isDark ? 'Switch to light mode' : 'Switch to dark mode')}
    >
      {isDark ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
    </button>
  );
}
