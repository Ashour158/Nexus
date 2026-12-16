'use client';

import { useNavLabel } from './navigation-locale';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useContext, createContext, useEffect, useState, type ReactNode } from 'react';
import { FileText, X } from 'lucide-react';
import { CRM_MODULE_GROUPS } from '@/config/module-registry';
import { cn } from '@/lib/cn';

type RecordLink = { href: string; title: string };
const Register = createContext<((title: string) => void) | null>(null);
const modules = CRM_MODULE_GROUPS.flatMap((group) => group.modules);

/** Register the resolved name only after the record has loaded successfully. */
export function RecordTab({ title }: { title?: string | null }) {
  const register = useContext(Register);
  useEffect(() => {
    if (title) register?.(title);
  }, [title, register]);
  return null;
}

/** Keep a short, session-local list of links. Never retain record payloads or drafts. */
export function RecordWorkspace({ children }: { children: ReactNode }) {
  const [records, setRecords] = useState<RecordLink[]>([]);
  const navLabel = useNavLabel();
  const pathname = usePathname();
  const router = useRouter();
  const register = useCallback((title: string) => {
    if (!pathname) return;
    setRecords((prev) => [{ href: pathname, title }, ...prev.filter((r) => r.href !== pathname)].slice(0, 6));
  }, [pathname]);
  const current = modules.find((m) => pathname === m.href || pathname?.startsWith(m.href + '/'));
  return (
    <Register.Provider value={register}>
      {records.length > 0 && (
        <nav aria-label={navLabel('Recent records')} className="rail-recent flex min-w-0 overflow-x-auto border-b border-outline-variant bg-surface text-sm">
          {current && (
            <Link href={current.href} className="flex shrink-0 items-center gap-2 border-e border-outline-variant px-4 py-2 font-semibold hover:bg-surface-container">
              <current.icon size={15} /> {navLabel(current.label, current.href)}
            </Link>
          )}
          {records.map(({ href, title }) => {
            const active = pathname === href;
            const Icon = modules.find((m) => href.startsWith(m.href + '/'))?.icon ?? FileText;
            return (
              <div key={href} className={cn('flex shrink-0 items-center border-e border-outline-variant pe-1',
                active ? 'bg-primary-container text-on-primary-container shadow-[inset_0_3px_var(--accent)]' : 'hover:bg-surface-container-low')}>
                <Link href={href} aria-current={active ? 'page' : undefined} title={title}
                  className="flex items-center gap-2 py-2 ps-3 pe-1">
                  <Icon size={15} className="text-primary" />
                  <span className="max-w-[160px] truncate">{title}</span>
                </Link>
                <button type="button" className="rounded p-1.5 hover:bg-surface-container-high" aria-label={`${navLabel('Close')} ${title}`}
                  onClick={() => {
                    const next = records.filter((r) => r.href !== href);
                    setRecords(next);
                    if (active) router.push(next[0]?.href ?? current?.href ?? '/dashboard');
                  }}>
                  <X size={13} />
                </button>
              </div>
            );
          })}
        </nav>
      )}
      {children}
    </Register.Provider>
  );
}
