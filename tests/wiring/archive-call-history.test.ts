import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

for (const file of ['docker-compose.yml', 'docker-compose.v2.yml']) {
  describe(file, () => {
    const { services } = parse(readFileSync(file, 'utf8'), { merge: true });
    for (const [caller, variable, target, db] of [
      ['crm-service', 'DATA_SERVICE_URL', 'data-service', 'nexus_data'],
      ['web', 'DATA_SERVICE_URL', 'data-service', 'nexus_data'],
      ['web', 'COMM_SERVICE_URL', 'comm-service', 'nexus_comm'],
    ]) {
      it(`starts ${target} when launching ${caller} and uses its actual port`, () => {
        const upstream = services[target].environment;
        expect(services[caller].environment[variable]).toBe(`http://${target}:${upstream.PORT}`);
        expect(upstream.DATABASE_URL).toContain(`@pgbouncer:6432/${db}`);
        const deps = services[caller].depends_on;
        expect(Array.isArray(deps) ? deps : Object.keys(deps)).toContain(target);
        if (caller === 'crm-service') {
          const token = services[caller].environment.INTERNAL_SERVICE_TOKEN;
          expect(token).toBeTruthy();
          expect(upstream.INTERNAL_SERVICE_TOKEN).toBe(token);
        }
      });
    }
  });
}
