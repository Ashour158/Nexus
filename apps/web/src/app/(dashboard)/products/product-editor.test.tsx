import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ProductEditor } from './product-editor';

const create = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/layout/record-tabs', () => ({ RecordTab: () => null }));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: () => true }));
vi.mock('@/hooks/use-products', () => ({
  useCreateProduct: () => ({ mutate: create }),
  useUpdateProduct: () => ({ mutate: update }),
}));

it('submits catalog, billing, tax and three-decimal price fields', () => {
  render(<ProductEditor />);
  for (const [label, value] of Object.entries({
    'Name (EN)': 'Care plan', SKU: 'CARE', Category: 'Support', Currency: 'KWD',
    'Billing type': 'RECURRING', 'Billing period': 'MONTHLY', 'List price': '30.125',
    'Unit cost': '12.125', 'Tax code': 'TAX',
  })) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByText('Create product'));
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    name: 'Care plan', sku: 'CARE', category: 'Support', currency: 'KWD', billingType: 'RECURRING',
    billingPeriod: 'MONTHLY', listPrice: 30.125, cost: 12.125, taxCode: 'TAX', taxable: true,
  });
});

it('updates without resetting pricing rules, custom fields or price tiers', () => {
  render(<ProductEditor product={{ id: 'p', name: 'Plan', sku: 'PLAN', currency: 'EGP', listPrice: '450', taxable: false }} />);
  fireEvent.change(screen.getByLabelText('Unit cost'), { target: { value: '0' } });
  fireEvent.click(screen.getByText('Save changes'));
  const change = update.mock.calls[0]?.[0];
  expect(change).toMatchObject({ id: 'p', data: { currency: 'EGP', listPrice: 450, cost: 0, taxable: false } });
  for (const key of ['pricingRules', 'customFields', 'priceTiers']) expect(change.data).not.toHaveProperty(key);
});

it('edits only the default price floor, preserving tier limits and promotion rules', () => {
  const rules = [{ type: 'BOGO' }, { type: 'FLOOR', floors: { DEFAULT: 60, SMB: 70 } }];
  render(<ProductEditor product={{ id: 'p', sku: 'PUMP', name: 'Pump', currency: 'USD',
    type: 'PHYSICAL', listPrice: '100', pricingRules: rules, taxable: true, isActive: true }} />);
  const minimum = screen.getByLabelText('Default minimum price');
  expect(minimum).toHaveValue(60);
  fireEvent.change(minimum, { target: { value: '101' } });
  fireEvent.click(screen.getByText('Save changes'));
  expect(screen.getByRole('alert')).toHaveTextContent('cannot exceed');
  fireEvent.change(minimum, { target: { value: '62.50' } });
  fireEvent.click(screen.getByLabelText('Taxable'));
  fireEvent.click(screen.getByLabelText('Active in catalog'));
  fireEvent.click(screen.getByText('Save changes'));
  expect(update.mock.calls.at(-1)?.[0].data).toMatchObject({ type: 'PHYSICAL', isActive: false, taxable: false,
    pricingRules: [{ type: 'BOGO' }, { type: 'FLOOR', floors: { DEFAULT: 62.5, SMB: 70 } }] });
});

it('preserves existing metadata when changing sales dates',()=>{
  render(<ProductEditor product={{ id:'abc',name:'Plan',sku:'S',currency:'USD',listPrice:'5',customFields:{support:'priority'} }}/>);
  fireEvent.change(screen.getByLabelText('Sales start'),{target:{value:'2030-02-01'}});
  fireEvent.change(screen.getByLabelText('Sales end'),{target:{value:'2030-01-01'}});
  fireEvent.click(screen.getByText('Save changes'));
  expect(screen.getByRole('alert').textContent).toContain('end on or after');
  fireEvent.change(screen.getByLabelText('Sales end'),{target:{value:'2031-01-01'}});
  fireEvent.click(screen.getByText('Save changes'));
  expect(update.mock.calls.at(-1)?.[0].data.customFields).toEqual({support:'priority',salesStart:'2030-02-01',salesEnd:'2031-01-01'});
});

it('adds and retires independent currency offers without changing the base price',()=>{
  const product = { id:'p', name:'Plan', sku:'PLAN', currency:'USD', listPrice:'450', customFields:{support:'priority'} };
  const {unmount} = render(<ProductEditor product={product}/>);
  fireEvent.click(screen.getByText('Add currency price'));
  for(const [field,value] of Object.entries({'Price currency':'KWD','Selling price':'30.125','Local unit cost':'15.125',
    'Minimum price':'22.125','Effective from':'2027-03-01'})) {
    fireEvent.change(screen.getByLabelText(field),{target:{value}});
  }
  fireEvent.click(screen.getByText('Save changes'));
  const data = update.mock.calls.at(-1)?.[0].data;
  expect(data).toMatchObject({listPrice:450,currency:'USD',customFields:{support:'priority',currencyPrices:[
    {currency:'KWD',listPrice:30.125,cost:15.125,floor:22.125,salesStart:'2027-03-01'},
  ]}});
  unmount();
  render(<ProductEditor product={{...product,customFields:data.customFields}}/>);
  fireEvent.click(screen.getByText('Remove KWD price'));
  fireEvent.click(screen.getByText('Save changes'));
  expect(update.mock.calls.at(-1)?.[0].data.customFields.currencyPrices).toEqual([]);
});
