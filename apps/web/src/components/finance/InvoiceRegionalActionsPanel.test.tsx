import { NavigationLocale } from '@/components/layout/navigation-locale';
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InvoiceRegionalActionsPanel } from './InvoiceRegionalActionsPanel';

vi.mock('@/stores/auth.store', () => ({ useAuthStore: () => null }));
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => ({ ConfirmDialog: null }) }));

it('requires explicit provider readiness and respects invoice eligibility', () => {
  const props = { invoiceId: 'one', invoiceNumber: 'INV-1', currency: 'USD', status: 'DRAFT' };
  const { rerender } = render(<InvoiceRegionalActionsPanel {...props} />);
  const pay = screen.getByRole('button', { name: /Generate Payment Link/i });
  const submit = screen.getByRole('button', { name: /Submit for Clearance/i });
  expect(pay).toBeDisabled();
  expect(submit).toBeDisabled();
  rerender(<InvoiceRegionalActionsPanel {...props} enabledProviders={['MOYASAR']} />);
  expect(pay).toBeDisabled();
  rerender(<InvoiceRegionalActionsPanel {...props} status="SENT" enabledProviders={['MOYASAR','ZATCA_SA_V2']} />);
  expect(pay).toBeEnabled();
  expect(submit).toBeEnabled();
  rerender(<InvoiceRegionalActionsPanel {...props} submitted enabledProviders={['ZATCA_SA_V2']} />);
  expect(submit).toBeDisabled();
});

it('labels disabled gateways and the tax selector in Arabic', () => {
  render(<NavigationLocale.Provider value="ar">
    <InvoiceRegionalActionsPanel invoiceId="one" invoiceNumber="INV-1" currency="KWD" status="DRAFT" />
  </NavigationLocale.Provider>);
  expect(screen.getByRole('button', { name: 'إنشاء رابط دفع' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'تقديم للاعتماد' })).toBeDisabled();
  expect(screen.getByLabelText('نظام الامتثال الضريبي')).toBeVisible();
  expect(screen.getByText(/مزوّد الضرائب معطّل/)).toBeVisible();
});
