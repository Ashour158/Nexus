import { SETUP_CATEGORIES } from './setup-registry';
import { canReadMail } from './outreach-access';

const personal = new Set(['profile', 'account', 'notifications']);
export function setupAccess(roles: string[], admin: boolean, can: (permission: string) => boolean) {
  const allowed = (path: string) => {
    const [, , section, child] = path.split('/');
    if (section === 'mail-accounts') return admin || canReadMail(can);
    if (!section || personal.has(section)) return true;
    if (section === 'company' && child === 'pipelines') return roles.includes('SUPER_ADMIN');
    if (admin) return true;
    if (section === 'users') return can('users:read') && can('users:invite');
    if (section === 'roles') return can('roles:read') && can('roles:update');
    if (section === 'approval-processes') return can('settings:update');
    return false;
  };
  const categories = SETUP_CATEGORIES.map(category => ({
    ...category, items: category.items.filter(item => allowed(item.href)),
  })).filter(category => category.items.length);
  return { allowed, categories };
}
