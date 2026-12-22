import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CRMPageHeader } from '@/components/ui/crm';
import { NavigationLocale, useWorkspaceLabel } from './navigation-locale';

function Workspace() {
  const label = useWorkspaceLabel();
  return <nav aria-label={label('Workspace actions')}>
    <CRMPageHeader title="Quotes" />
    <button>{label('New deal')}</button>
    <span>{label('ACME West')}</span>
  </nav>;
}

describe('workspace localization', () => {
  it('translates navigation, CRM titles and seller actions without replacing custom names', () => {
    const { rerender } = render(<NavigationLocale.Provider value="ar"><Workspace /></NavigationLocale.Provider>);
    expect(screen.getByRole('navigation', { name: 'إجراءات مساحة العمل' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'عروض الأسعار' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'صفقة جديدة' })).toBeTruthy();
    expect(screen.getByText('ACME West')).toBeTruthy();
    rerender(<NavigationLocale.Provider value="en"><Workspace /></NavigationLocale.Provider>);
    expect(screen.getByRole('heading', { name: 'Quotes' })).toBeTruthy();
  });
});
