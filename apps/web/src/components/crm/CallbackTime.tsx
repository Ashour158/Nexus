import { useContext } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';

export type CallbackTime = { time: string; zone: string };
export const defaultTime = () => ({ time: '10:00', zone: Intl.DateTimeFormat().resolvedOptions().timeZone });

// Sample the offsets on both sides of the requested date. A skipped or
// repeated wall-clock minute has no single safe interpretation.
export function callbackInstant(day: string, { time, zone }: CallbackTime): string | null {
  if (!day || !time || !zone) return null;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const wall = (ms: number) => {
      const p = Object.fromEntries(formatter.formatToParts(ms).map(part => [part.type, part.value]));
      return Date.parse(p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':00Z');
    };
    const target = Date.parse(day + 'T' + time + ':00Z');
    const candidates = new Set([-86400000, 0, 86400000].map(delta => {
      const sample = target + delta;
      return target + sample - wall(sample);
    }));
    const matches = Array.from(candidates).filter(ms => wall(ms) === target);
    return matches.length === 1 ? new Date(matches[0]!).toISOString() : null;
  } catch { return null; }
}

export function CallbackFields({ day, value, change, disabled }: {
  day: string; value: CallbackTime; change: (value: CallbackTime) => void; disabled: boolean;
}) {
  const ar = useContext(NavigationLocale) === 'ar';
  const due = callbackInstant(day, value);
  const zones = (Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] }).supportedValuesOf?.('timeZone');
  return <>
    <label>{ar ? 'موعد معاودة الاتصال' : 'Callback time'}
      <input className="block w-full rounded border p-2" type="time" disabled={disabled} required value={value.time}
        onChange={event => change({ time: event.target.value, zone: value.zone })} />
    </label>
    <label>{ar ? 'المنطقة الزمنية للعميل' : 'Customer time zone'}
      <input className="block w-full rounded border p-2" required disabled={disabled} list="callback-zones"
        value={value.zone} onChange={event => change({ time: value.time, zone: event.target.value })} />
    </label>
    <datalist id="callback-zones">{['UTC', ...(zones ?? [])].map(z => <option value={z} key={z} />)}</datalist>
    <small>{due ? (ar ? 'وقتُك المحلي · ' : 'Your local time · ') + new Date(due).toLocaleString() :
      (ar ? 'اختر منطقة زمنية صالحة ووقتًا محليًا غير ملتبس.' : 'Choose a valid time zone and an unambiguous local time.')}</small>
  </>;
}
