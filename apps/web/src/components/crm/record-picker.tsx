'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

import { useEffect, useId, useState } from 'react';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { useProducts } from '@/hooks/use-products';
import { useAccounts } from '@/hooks/use-accounts';
import { useContacts } from '@/hooks/use-contacts';
import { useDeals } from '@/hooks/use-deals';
import { useLeads } from '@/hooks/use-leads';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';

const labels = {
  accountId: 'Account',
  contactId: 'Contact',
  dealId: 'Deal',
  leadId: 'Lead',
  ownerId: 'Owner',
  productId: 'Product',
};

type RecordField = keyof typeof labels;
export type RelatedToField = Exclude<RecordField, 'ownerId' | 'productId'>;
export interface RelatedRecord {
  relatedToField: RelatedToField;
  relatedToId: string;
}

interface PickerProps {
  field: RecordField;
  value: string;
  onChange: (value: string) => void;
  id?: string;
  label?: string;
  accountId?: string;
}

interface SearchProps extends PickerProps {
  search: string;
  onSearchChange: (value: string) => void;
}

function Options({ value, onChange, field, onSearchChange, id, options, query }: SearchProps & {
  options: ComboboxOption[];
  query: { isLoading: boolean; isError: boolean; isPlaceholderData: boolean };
}) {
  const tr = useWorkspaceLabel();
  // Keep the chosen label visible even when a later search returns another page.
  const [selected, setSelected] = useState<ComboboxOption>();
  return (
    <Combobox
      id={id}
      value={value}
      placeholder={tr(`Search ${labels[field].toLowerCase()}…`)}
      options={options}
      selectedLabel={selected?.id === value ? selected.label : undefined}
      isLoading={query.isLoading || query.isPlaceholderData}
      emptyLabel={tr(query.isError ? 'Search unavailable. Try again.' : 'No matches')}
      onSearchChange={onSearchChange}
      onChange={(next) => {
        setSelected(options.find((option) => option.id === next));
        onChange(next ?? '');
      }}
    />
  );
}

function Accounts(props: SearchProps) {
  const query = useAccounts({ search: props.search, limit: 100 });
  const options = (query.data?.data ?? []).map((a) => ({ id: a.id, label: a.name, sublabel: a.website ?? undefined }));
  return <Options {...props} query={query} options={options} />;
}

function Deals(props: SearchProps) {
  const query = useDeals({ search: props.search });
  const options = (query.data?.data ?? []).map((d) => ({ id: d.id, label: d.name, sublabel: `${d.currency} ${d.amount}` }));
  return <Options {...props} query={query} options={options} />;
}

function personOption(person: {
  id: string; firstName: string; lastName: string; email?: string | null; company?: string | null; phone?: string | null;
}) {
  const name = [person.firstName, person.lastName].filter(Boolean).join(' ');
  return {
    id: person.id,
    label: name || person.email || 'Unnamed',
    sublabel: [person.company, person.email, person.phone].filter(Boolean).join(' · '),
  };
}

// CRM and auth match individual fields. Search by the longest name token
// remotely, then let the combobox match the entire displayed name locally.
function personSearch(text: string) {
  const search = text.split(/\s+/).reduce((a, b) => a.length > b.length ? a : b);
  return { search, limit: 100 };
}

function Contacts(props: SearchProps) {
  const query = useContacts({ ...personSearch(props.search), accountId: props.accountId });
  return <Options {...props} query={query} options={(query.data?.data ?? []).map(personOption)} />;
}

function Leads(props: SearchProps) {
  const query = useLeads(personSearch(props.search));
  return <Options {...props} query={query} options={(query.data?.data ?? []).map(personOption)} />;
}

function Owners(props: SearchProps) {
  const query = useUsers(personSearch(props.search));
  const userId = useAuthStore((s) => s.userId);
  const displayName = useAuthStore((s) => s.displayName);
  const options = (query.data?.data ?? []).filter((u) => u.isActive !== false).map(personOption);
  if (userId && !options.some((option) => option.id === userId)) {
    options.unshift({ id: userId, label: displayName || 'Me', sublabel: '' });
  }
  return <Options {...props} query={query} options={options} />;
}

function Products(props: SearchProps) {
  const query = useProducts({ search: props.search || undefined, limit: 50 });
  const options = (query.data?.data ?? []).map(p => ({ id: p.id, label: p.name, sublabel: p.sku }));
  return <Options {...props} query={query} options={options} />;
}

const pickers = { productId: Products, accountId: Accounts, dealId: Deals, contactId: Contacts, leadId: Leads, ownerId: Owners };

export function RecordPicker(props: PickerProps) {
  const tr = useWorkspaceLabel();
  const generatedId = useId();
  const id = props.id ?? generatedId;
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(text.trim()), 200);
    return () => clearTimeout(timer);
  }, [text]);

  const Picker = pickers[props.field];
  return (
    <div className="min-w-0" onBlur={() => setText('')}>
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-on-surface">{props.label ?? tr(labels[props.field])}</label>
      <Picker {...props} id={id} search={search} onSearchChange={setText} />
    </div>
  );
}

export function RelatedRecordPicker({ value, onChange }: {
  value: RelatedRecord;
  onChange: (value: RelatedRecord) => void;
}) {
  const { relatedToField, relatedToId } = value;
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-3">
      <label className="text-sm font-medium text-on-surface">
        Related to
        <select
          className="mt-1 block h-9 w-full rounded-md border border-border bg-background px-2 text-sm"
          value={relatedToField}
          onChange={(event) => onChange({ relatedToField: event.target.value as RelatedToField, relatedToId: '' })}
        >
          {(['dealId', 'contactId', 'leadId', 'accountId'] as const).map((field) => (
            <option key={field} value={field}>{labels[field]}</option>
          ))}
        </select>
      </label>
      <RecordPicker
        key={relatedToField}
        field={relatedToField}
        value={relatedToId}
        onChange={(id) => onChange({ relatedToField, relatedToId: id })}
      />
    </div>
  );
}
