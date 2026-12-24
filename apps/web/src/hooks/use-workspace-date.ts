import { useProfile } from '@/hooks/use-profile';
import { useI18n } from '@/i18n/provider';

export function useWorkspaceDate() {
  const { data } = useProfile();
  const { locale } = useI18n();
  const format = data?.profile?.dashboardLayout?.dateFormat;
  let timeZone = data?.timezone || undefined;
  try { new Intl.DateTimeFormat(locale, { timeZone }); } catch { timeZone = undefined; }
  const dateFormat = format ? new Intl.DateTimeFormat(format === 'YYYY-MM-DD' ? 'sv-SE' : format === 'MM/DD/YYYY' ? 'en-US' : 'en-GB',
    {day:'2-digit',month:'2-digit',year:'numeric',timeZone}) : new Intl.DateTimeFormat(locale, {dateStyle:'medium',timeZone});
  const timeFormat = new Intl.DateTimeFormat(locale,{hour:'numeric',minute:'2-digit',timeZone,timeZoneName:'short'});
  const dayFormat = new Intl.DateTimeFormat('sv-SE', {timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  function display(value: Date | string | null | undefined, time = true) {
    if (!value) return '—';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '—';
    return dateFormat.format(date) + (time ? ' · ' + timeFormat.format(date) : '');
  }
  return { display, dayKey: dayFormat.format, time: timeFormat.format, timeZone };
}
