'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BriefcaseBusiness, Menu, PanelsTopLeft, Search, Users } from 'lucide-react';
import { useUiStore } from '@/stores/ui.store';
import { useNavLabel } from './navigation-locale';

export function MobileNav({ onSearch }: { onSearch: () => void }) {
  const label = useNavLabel();
  const path = usePathname() ?? '';
  const setOpen = useUiStore((s) => s.setSidebarOpenOnMobile);

  return (
    <nav className="rail-mobile" aria-label={label('Mobile navigation')}>
      <button type="button" onClick={() => setOpen(true)}
        aria-controls="nexus-sidebar" aria-label={label('Open navigation')}>
        <Menu size={20} />{label('Menu')}
      </button>
      <Link href="/dashboard" aria-current={path === '/dashboard' ? 'page' : undefined}>
        <PanelsTopLeft size={20} />{label('Home')}
      </Link>
      <button type="button" aria-haspopup="dialog" aria-label={label('Search Nexus')} onClick={onSearch}>
        <Search size={20} />{label('Search')}
      </button>
      <Link href="/deals" aria-current={path.startsWith('/deals') ? 'page' : undefined}>
        <BriefcaseBusiness size={20} />{label('Deals', '/deals')}
      </Link>
      <Link href="/contacts" aria-current={path.startsWith('/contacts') ? 'page' : undefined}>
        <Users size={20} />{label('Contacts', '/contacts')}
      </Link>
    </nav>
  );
}
