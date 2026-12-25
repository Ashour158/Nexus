import { moduleAccess } from './navigation-visibility';

const modules = new Set(['leads','accounts','contacts','deals','pipeline','activities','calendar','tasks','notes','rfqs']);
export function salesPageAllowed(path:string, roles:string[], admin:boolean, can:(permission:string)=>boolean) {
  if (admin) return true;
  const [,resource,action,mode] = path.split('/');
  if (!modules.has(resource)) return true;
  if (path === '/accounts/duplicates' || path === '/contacts/duplicates') return roles.some(role => role.toLowerCase() === 'manager');
  const key = resource === 'tasks' ? 'activities' : resource === 'rfqs' ? 'quotes' : resource;
  if (action === 'new') return can(key + ':create');
  if (mode === 'edit' && !can(key + ':update')) return false;
  return moduleAccess(roles,admin,can)(path);
}
