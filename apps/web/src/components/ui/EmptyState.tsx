import { Inbox, CalendarDays, ShieldCheck, History, Timer, AlertTriangle, Ticket, Building2, Tag, Users, FileText, BarChart3, RefreshCw, Plug, Search, Lock, Link2, Clock, Folders, Handshake, Puzzle, Compass, Webhook } from 'lucide-react';

const emptyIcons = {
  Inbox, Timer, AlertTriangle, Ticket, Building2, Tag, Users, FileText, BarChart3, RefreshCw,
  Plug, Search, Lock, Link2, Clock, Folders, Handshake, Puzzle, Compass, Webhook,
  Activities: CalendarDays, AUD: History, calendar: CalendarDays, chart: BarChart3,
  Consent: ShieldCheck, Deals: Handshake, DOC: FileText, DUP: Users, EVT: CalendarDays,
  folder: Folders, HIST: History, market: Building2, note: FileText, order: FileText,
  people: Users, quote: FileText, Records: Folders, table: Folders, timeline: History,
  verified: ShieldCheck,
};

interface EmptyStateProps {
  icon?: string;
  title: string;
  description?: string;
  cta?: {
    label: string;
    onClick?: () => void;
    href?: string;
  };
  secondaryCta?: {
    label: string;
    onClick?: () => void;
    href?: string;
  };
  compact?: boolean;
}

export function EmptyState({
  icon = 'Inbox',
  title,
  description,
  cta,
  secondaryCta,
  compact = false,
}: EmptyStateProps) {
  const wrapperClass = compact
    ? 'flex flex-col items-center justify-center px-4 py-8 text-center'
    : 'flex flex-col items-center justify-center px-6 py-16 text-center';

  const Icon = Object.hasOwn(emptyIcons, icon) ? emptyIcons[icon as keyof typeof emptyIcons] : Inbox;
  const titleClass = compact
    ? 'text-sm font-semibold text-on-surface'
    : 'text-base font-semibold text-on-surface';
  const descClass = compact
    ? 'mt-1 max-w-xs text-xs text-on-surface-variant'
    : 'mt-2 max-w-sm text-sm text-on-surface-variant';

  const renderCta = (
    item: NonNullable<EmptyStateProps['cta']>,
    primary: boolean
  ) => {
    const cls = `mt-3 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors ${
      primary
        ? 'bg-primary text-on-primary hover:opacity-90'
        : 'bg-surface-container-high text-on-surface hover:bg-surface-container-highest'
    }`;
    if (item.href) return <a href={item.href} className={cls}>{item.label}</a>;
    return (
      <button type="button" onClick={item.onClick} className={cls}>
        {item.label}
      </button>
    );
  };

  return (
    <div className={wrapperClass}>
      <Icon aria-hidden="true" size={compact ? 22 : 32} strokeWidth={1.6} className="mb-3 text-primary" />
      <p className={titleClass}>{title}</p>
      {description ? <p className={descClass}>{description}</p> : null}
      <div className="flex flex-wrap justify-center gap-2">
        {cta ? renderCta(cta, true) : null}
        {secondaryCta ? renderCta(secondaryCta, false) : null}
      </div>
    </div>
  );
}
