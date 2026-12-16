import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CRM_MODULES, CRM_SERVICE_NAMES } from '../module-registry';

/**
 * The registry is the System Map's source of truth, so it must not advertise
 * services that no longer run.
 *
 * accounts-service and contacts-service were reduced to a DEPRECATED.md stub when
 * their routes moved to crm-service, but the registry still named them: the
 * System Map counted 33 services when 31 run, and two module cards told the user
 * their data was served by a service that does not exist. This test fails the
 * moment the registry drifts from the tree again.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_DIR = path.resolve(HERE, '../../../../../services');

const hasSource = (name: string) => existsSync(path.join(SERVICES_DIR, name, 'src'));

describe('module registry', () => {
  it('lists only services that exist with source', () => {
    const dead = CRM_SERVICE_NAMES.filter((name) => !hasSource(name));
    expect(dead).toEqual([]);
  });

  it('never attributes a module to a service directory that is only a stub', () => {
    const offenders: string[] = [];
    for (const mod of CRM_MODULES) {
      for (const name of mod.service.split(',').map((s) => s.trim())) {
        // Skip display phrases ("web", "all services"): only flag names that
        // exist as a directory but carry no source, i.e. decommissioned stubs.
        if (existsSync(path.join(SERVICES_DIR, name)) && !hasSource(name)) {
          offenders.push(`${mod.id} -> ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('routes the contacts and accounts modules at crm-service', () => {
    for (const id of ['contacts', 'accounts']) {
      const mod = CRM_MODULES.find((m) => m.id === id);
      expect(mod, `${id} module missing`).toBeDefined();
      expect(mod!.service).toBe('crm-service');
    }
  });
});
