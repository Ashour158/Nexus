// alsStore lives on the request-context subpath; the three scope functions are
// exported from the package root (tenant-scope.ts), not from the subpath. A
// subpath narrows an entry point, so the import is corrected here rather than the
// subpath's exports map being widened to match a wrong import.
export { alsStore } from '@nexus/service-utils/request-context';
export { enterTenantScope, runInTenantScope, currentTenantScope } from '@nexus/service-utils';
