'use client';

import { useContext, useEffect, useState } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { apiClients } from '@/lib/api-client';
import type { CustomField } from '@/hooks/use-custom-modules';

type View = {
  id: string; version: number; name: string; shared: boolean; fieldIds: string[]; changed: boolean;
};
type Library = { views: View[]; canShare: boolean };
type Props = {
  moduleId: string;
  fields: CustomField[];
  columns: CustomField[];
  apply: (ids: string[]) => void;
};

export function ColumnViews(props: Props & { close: () => void }) {
  const { moduleId, fields, columns, apply, close } = props;
  const ar = useContext(NavigationLocale) === 'ar';
  const t = (en: string, arabic: string) => ar ? arabic : en;
  const path = '/custom-modules/' + encodeURIComponent(moduleId) + '/column-views';
  const [library, setLibrary] = useState<Library>();
  const [reload, setReload] = useState(0);
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; action: 'replace' | 'remove' }>();
  const catalog = new Map(fields.map(f => [f.id, f.label]));
  const fieldIds = columns.map(f => f.id);

  useEffect(() => {
    let active = true;
    setFailed(false);
    apiClients.customModules.get<Library>(path).then(data => {
      if (!active) return;
      if (Array.isArray(data?.views)) setLibrary(data);
      else setFailed(true);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [path, reload]);

  async function save(action: 'create' | 'replace' | 'remove', view?: View) {
    if (busy || !library) return;
    setBusy(true);
    setMessage('');
    const api = apiClients.customModules;
    try {
      if (action === 'create') {
        await api.post(path, { name: name.trim(), fieldIds, shared: library.canShare && shared });
        setName('');
        setShared(false);
      } else if (view) {
        const url = path + '/' + encodeURIComponent(view.id);
        if (action === 'replace') await api.patch(url, { version: view.version, fieldIds });
        else await api.delete(url, { params: { version: view.version } });
      }
      setMessage(action === 'remove' ? t('View deleted', 'تم حذف العرض') : t('View saved', 'تم حفظ العرض'));
    } catch (err) {
      const conflict = (err as { response?: { status?: number } }).response?.status === 409;
      setMessage(conflict
        ? t('Check for an existing name or changed fields before retrying.', 'تحقق من الاسم والحقول قبل إعادة المحاولة.')
        : t('Could not confirm this change. Check the refreshed list before retrying.', 'تعذر تأكيد التغيير. راجع القائمة المحدثة قبل المحاولة.'));
    } finally {
      setBusy(false);
      setConfirm(undefined);
      setLibrary(undefined);
      setReload(value => value + 1);
    }
  }

  return <Modal open onClose={() => { if (!busy) close(); }} title={t('Saved views', 'العروض المحفوظة')} size="lg">
    <p className="text-sm">{t('Save the current columns to use on other devices. Views contain no record values.',
      'احفظ الأعمدة الحالية لاستخدامها على أجهزة أخرى. لا تتضمن العروض قيم السجلات.')}</p>
    {message && <p role="status" className="my-2 text-sm">{message}</p>}
    {failed ? <div role="alert">{t('Could not load views.', 'تعذر تحميل العروض.')}
      <Button onClick={() => setReload(value => value + 1)}>{t('Retry','إعادة المحاولة')}</Button></div>
      : !library ? <p role="status">{t('Loading…','جار التحميل…')}</p>
      : <fieldset disabled={busy} className="my-3 min-w-0 space-y-3 text-sm">
        <p className="break-words text-on-surface-variant">{columns.map(f => f.label).join(' · ')}</p>
        <div className="flex flex-wrap gap-2">
          <input className="min-w-32 flex-1 rounded border bg-surface p-2" aria-label={t('View name','اسم العرض')}
            placeholder={t('View name','اسم العرض')} maxLength={80} value={name}
            onChange={event => setName(event.target.value)} />
          <Button disabled={!name.trim() || !fieldIds.length} onClick={() => void save('create')}>{t('Save view','حفظ العرض')}</Button>
        </div>
        {library.canShare && <label className="flex items-center gap-2">
          <input type="checkbox" checked={shared} onChange={event => setShared(event.target.checked)} />
          {t('Share with everyone who can read this module','مشاركة مع كل من يستطيع قراءة هذه الوحدة')}
        </label>}
        <ul className="max-h-[42dvh] divide-y overflow-y-auto">
          {library.views.map(view => {
            const ids = view.fieldIds.filter(id => catalog.has(id));
            const changed = view.changed || ids.length !== view.fieldIds.length;
            return <li key={view.id} className="space-y-1 py-3">
              <strong className="break-words">{view.name}</strong> · {view.shared ? t('Shared','مشترك') : t('Personal','شخصي')}
              <p className="break-words text-xs">{ids.map(id => catalog.get(id)).join(' · ')}</p>
              {changed && <p>{t('Unavailable columns omitted.', 'تم استبعاد الأعمدة غير المتاحة.')}</p>}
              {confirm?.id === view.id ? <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void save(confirm.action, view)}>
                  {confirm.action === 'remove' ? t('Confirm deletion','تأكيد الحذف') : t('Confirm replacement','تأكيد الاستبدال')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirm(undefined)}>{t('Cancel','إلغاء')}</Button>
              </div> : <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" disabled={!ids.length} onClick={() => { apply(ids); close(); }}>{t('Use view','استخدام العرض')}</Button>
                {(!view.shared || library.canShare) && <>
                  <Button size="sm" variant="ghost" onClick={() => setConfirm({ id: view.id, action: 'replace' })}>{t('Replace with current columns','استبدال بالأعمدة الحالية')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirm({ id: view.id, action: 'remove' })}>{t('Delete','حذف')}</Button>
                </>}
              </div>}
            </li>;
          })}
        </ul>
      </fieldset>}
  </Modal>;
}
