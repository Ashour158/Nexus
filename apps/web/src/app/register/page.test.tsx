// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import RegisterPage from './page';

it('retains the server option list when the browser ships different locale data', () => {
  // The registration route loads before the browser renders its client subtree.
  const browserZones = vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Europe/Paris']);
  try {
    render(<RegisterPage />);
    fireEvent.click(screen.getByText('Company details and time zone'));
    const zone = screen.getByLabelText('Time zone') as HTMLSelectElement;
    const country = screen.getByLabelText('Country') as HTMLSelectElement;
    expect(zone.value).toBe('UTC');
    expect(Array.from(zone.options, opt => opt.value)).toContain('Africa/Cairo');
    expect(country.options.length).toBeGreaterThan(200);
    fireEvent.change(country, { target: { value: 'Egypt' } });
    fireEvent.change(zone, { target: { value: 'Africa/Cairo' } });
    expect(country.value).toBe('Egypt');
    expect(zone.value).toBe('Africa/Cairo');
  } finally {
    browserZones.mockRestore();
  }
});
