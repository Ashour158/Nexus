import { SUPPORTED_CURRENCIES } from '@/lib/currency';

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
const countryCodes = [
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ',
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR',
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP',
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ',
  'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ',
  'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW',
].join(' ').split(' ');

function options(labels: string[]) {
  return labels.map(value => ({ value, label: value }));
}

export const taxCountries = countryCodes.map(value => ({ value, label: regionNames.of(value) ?? value }))
  .sort((a, b) => a.label.localeCompare(b.label));
export const countries = options(countryCodes.map(code => regionNames.of(code) ?? code).sort());
export const industries = options([
  'Agriculture', 'Automotive', 'Banking', 'Biotechnology', 'Construction', 'Consulting', 'Education',
  'Energy', 'Financial services', 'Food and beverage', 'Government', 'Healthcare', 'Hospitality',
  'Insurance', 'Logistics', 'Manufacturing', 'Media', 'Medical devices', 'Nonprofit', 'Pharmaceuticals',
  'Professional services', 'Real estate', 'Retail', 'Software', 'Technology', 'Telecommunications',
  'Transportation', 'Wholesale and distribution', 'Other',
]);
const currencyNames = new Intl.DisplayNames(['en'], { type: 'currency' });
export const currencies = [...new Set<string>([
  ...SUPPORTED_CURRENCIES.map(item => item.code), 'KWD', 'BHD', 'OMR', 'QAR', 'JOD', 'INR', 'CHF',
  ...Intl.supportedValuesOf('currency'),
])].sort().map(value => ({ value, label: value + ' · ' + (currencyNames.of(value) ?? value) }));

// Keep legacy values selectable, including if the user changes their mind mid-edit.
export function withSaved(items: typeof countries, saved?: string | null) {
  return saved && !items.some(item => item.value === saved)
    ? [{ value: saved, label: saved }, ...items]
    : items;
}
