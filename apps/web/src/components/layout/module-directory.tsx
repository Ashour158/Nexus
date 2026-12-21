'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Search } from 'lucide-react';
import { roleGroups } from '@/config/navigation-visibility';
import { CRM_MODULE_GROUPS, CRM_MODULES } from '@/config/module-registry';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useAuthStore } from '@/stores/auth.store';
import { useUiStore } from '@/stores/ui.store';
import { useNavLabel } from './navigation-locale';

type DirectoryProps = { visible?: (href: string) => boolean; names?: Record<string, string>; onOpenChange: (open: boolean) => void };

export function ModuleDirectory({ onOpenChange, names = {}, visible }: DirectoryProps) {
  const label = useNavLabel();
  const pathname = usePathname();
  const roles = useAuthStore(s => s.roles);
  const admin = useAuthStore((s) => s.isAdmin());
  const setMobileOpen = useUiStore((s) => s.setSidebarOpenOnMobile);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const modules = CRM_MODULES.filter((item) => {
    if (item.adminOnly && !admin) return false;
    if (visible && !visible(item.href)) return false;
    const text = [names[item.href] || item.label, item.label, item.groupLabel, item.href, label(item.label, item.href), label(item.groupLabel)];
    if (item.href === '/accounts') text.push(label('Companies'));
    return text.some((value) => value.toLowerCase().includes(term));
  });

  useEffect(() => input.current?.focus(), []);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="rail-directory">
        <DialogTitle>{label('All modules')}</DialogTitle>
        <DialogDescription className="sr-only">{label('Search modules')}</DialogDescription>
        <label className="my-4 flex items-center gap-2 rounded-lg border border-outline-variant bg-surface-container-low px-3 focus-within:border-primary">
          <Search size={17} aria-hidden />
          <input ref={input} type="search" value={query} placeholder={label('Search modules')}
            aria-label={label('Search modules')} onChange={(event) => setQuery(event.target.value)}
            className="w-full min-w-0 bg-transparent py-2.5 text-base outline-none md:text-sm" />
        </label>
        {!modules.length && <p role="status">{label('No matching modules')}</p>}
        <div className="rail-modules">
          {roleGroups(CRM_MODULE_GROUPS, roles).map((group) => {
            const entries = modules.filter((item) => item.groupId === group.id);
            if (!entries.length) return null;
            return (
              <section key={group.id}>
                <h3>{label(group.label)}</h3>
                {entries.map(({ href, label: name, icon: Icon, status }) => (
                  <Link key={href} href={href} prefetch={false} aria-current={pathname === href ? 'page' : undefined}
                    onClick={() => { onOpenChange(false); setMobileOpen(false); }}>
                    <Icon size={16} aria-hidden />
                    <span>{names[href] || label(name, href)}</span>
                    {status === 'preview' && <small>{label('Preview')}</small>}
                  </Link>
                ))}
              </section>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
