import { countries, industries } from '@/lib/profile-options';
import RegistrationForm from './registration-form';

// Node and browsers can ship different region names and time zone catalogs.
// Send one set of values and labels with the page so hydration preserves the form.
const zones = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];
const fields = [
  ['country', 'Country', countries],
  ['industry', 'Industry', industries],
  ['timezone', 'Time zone', zones.map(value => ({ value, label: value }))],
] as const;

export default function RegisterPage() {
  return <RegistrationForm fields={fields} />;
}
