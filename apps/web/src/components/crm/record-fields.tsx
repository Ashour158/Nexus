'use client';
import { useI18n } from '@/i18n/provider';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

type Definition = {
  id: string;
  apiKey: string;
  name: string;
  fieldType: string;
  required: boolean;
  options: unknown;
};
type Fields = Record<string, unknown>;
export function RecordFields({
  entity,
  value,
  onChange,
}: {
  entity: 'lead' | 'contact' | 'deal' | 'account';
  value: Fields;
  onChange: (next: Fields) => void;
}) {
  const {locale,t} = useI18n();
  const tenant = useAuthStore((s) => s.tenantId);
  const query = useQuery({
    queryKey: ['effective-fields', tenant, entity,locale],
    queryFn: () => api.get<Definition[]>('/custom-fields', { params: { entityType: entity, locale } }),
  });
  if (query.isError)
    return (
      <div role="alert">
        Additional fields could not be loaded.{' '}
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </div>
    );
  if (!query.data?.length) return null;
  return (
    <fieldset className="col-span-full grid gap-3 p-3">
      <legend className="font-medium">{locale === 'ar' ? 'بيانات إضافية' : 'Additional details'}</legend>
      {query.data.map(({ id, apiKey, name, fieldType, required, options }) => {
        const current = value[apiKey];
        const update = (v: unknown) => onChange({ ...value, [apiKey]: v });
        const multi = fieldType === 'multiselect';
        const style = 'block w-full rounded-md border border-outline-variant bg-surface p-2 text-sm';
        const choices = Array.isArray(options)
          ? options.map(o => typeof o === 'string' ? o : String(o?.value ?? '')).filter(Boolean)
          : [];
        return (
          <label key={id} className="text-sm">
            {name}
            {required ? ' *' : ''}
            {multi || fieldType === 'select' || fieldType === 'checkbox' ? (
              <select
                multiple={multi}
                className={style}
                required={required}
                value={multi ? (Array.isArray(current) ? current.map(String) : []) : String(current ?? '')}
                onChange={(e) =>
                  update(
                    multi
                      ? Array.from(e.target.selectedOptions, (o) => o.value)
                      : fieldType === 'checkbox' && e.target.value
                        ? e.target.value === 'true'
                        : e.target.value,
                  )
                }
              >
                {!multi && <option value="">{locale === 'ar' ? 'اختر…' : 'Select…'}</option>}
                {fieldType === 'checkbox' ? (
                  <>
                    <option value="true">{t('dailySales.Yes',undefined,'Yes')}</option>
                    <option value="false">{t('dailySales.No',undefined,'No')}</option>
                  </>
                ) : (
                  choices.map((o) => <option key={o}>{o}</option>)
                )}
              </select>
            ) : (
              <input
                className={style}
                type={['date', 'url', 'number', 'email'].includes(fieldType) ? fieldType : 'text'}
                step={fieldType === 'number' ? 'any' : undefined}
                required={required}
                value={String(current ?? '')}
                onChange={(e) =>
                  update(fieldType === 'number' && e.target.value ? e.target.valueAsNumber : e.target.value)
                }
              />
            )}
          </label>
        );
      })}
    </fieldset>
  );
}
