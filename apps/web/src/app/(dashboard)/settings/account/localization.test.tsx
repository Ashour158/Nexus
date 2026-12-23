import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SettingsPage from './page';

const profile = vi.hoisted(() => ({
  data:{locale:'en',timezone:'UTC',profile:{dashboardLayout:{density:'compact'}}},
  save:vi.fn(), refresh:vi.fn(),
}));
vi.mock('next/navigation', () => ({useRouter:()=>({refresh:profile.refresh})}));
vi.mock('@/hooks/use-profile', () => ({
  useProfile:()=>({data:profile.data}),
  useUpdateProfile:()=>({mutate:profile.save}),
}));
afterEach(cleanup);

it('persists language, zone, display date and default currency without discarding layout settings', () => {
  render(<SettingsPage/>);
  fireEvent.click(screen.getByRole('button',{name:'Localization'}));
  const choose = (name:string,value:string) => fireEvent.change(screen.getByRole('combobox',{name}),{target:{value}});
  choose('Language','ar');
  choose('Timezone','Africa/Cairo');
  choose('Date format','YYYY-MM-DD');
  choose('Currency','EGP');
  fireEvent.click(screen.getByRole('button',{name:'Save changes'}));
  expect(profile.save.mock.calls[0]?.[0]).toEqual({
    locale:'ar',timezone:'Africa/Cairo',dashboardLayout:{density:'compact',dateFormat:'YYYY-MM-DD',currency:'EGP'},
  });
  expect(profile.refresh).not.toHaveBeenCalled();
});
