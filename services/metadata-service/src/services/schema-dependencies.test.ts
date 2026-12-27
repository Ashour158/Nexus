import { expect, it, vi } from 'vitest';
import { Prisma } from '../../../../node_modules/.prisma/metadata-client/index.js';
import { createCustomRecordsService } from './custom-records.service.js';
import { createCustomModulesService } from './custom-modules.service.js';
import { createConfigService } from './config.service.js';

const address = { tenantId: 'tenant', moduleId: 'm' };
const field = { ...address, apiName: 'amount', id: 'f', type: 'NUMBER' };
const moduleRow = { id: 'm', apiName: 'lines', isActive: false };

function setup() {
  const db = {
    customModule: {
      findFirst: vi.fn().mockResolvedValue(moduleRow), findMany: vi.fn().mockResolvedValue([moduleRow]),
      delete: vi.fn().mockResolvedValue(moduleRow), update: vi.fn(),
    },
    customModuleField: {
      findFirst: vi.fn().mockResolvedValue(field), findMany: vi.fn().mockResolvedValue([]),
      delete: vi.fn(), update: vi.fn(), deleteMany: vi.fn(),
    },
    customModuleLayout: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
    customRecord: { findFirst: vi.fn(), deleteMany: vi.fn() },
    relatedListConfig: { findFirst: vi.fn() },
    customColumnView: { findFirst: vi.fn() },
    globalPicklistSet: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async fn => fn(db)),
  };
  const service = createCustomModulesService(db as never);
  return { db, service, remove: () => service.removeField('tenant', 'm', 'f') };
}

it('checks exact tenant and module before reading dependencies', async () => {
  const { db, remove } = setup();
  db.customModuleField.findFirst.mockResolvedValue(null);
  await expect(remove()).rejects.toThrow();
  expect(db.customModuleField.findFirst).toHaveBeenCalledWith({ where: { ...address, id: 'f' } });
  expect(db.customRecord.findFirst).not.toHaveBeenCalled();
});

it('protects saved values on removal, rename and type changes but allows relabeling', async () => {
  const { db, service, remove } = setup();
  db.customRecord.findFirst.mockResolvedValue({ id: 'archived' });
  await expect(remove()).rejects.toThrow(/saved values/);
  for (const input of [{ apiName: 'price' }, { type: 'TEXT' }]) {
    await expect(service.updateField('tenant', 'm', 'f', input)).rejects.toThrow(/saved values/);
  }
  expect(db.customRecord.findFirst).toHaveBeenCalledWith({
    where: { ...address, data: { path: ['amount'], not: expect.anything() } }, select: { id: true },
  });
  await service.updateField('tenant', 'm', 'f', { label: 'Price' });
  expect(db.customModuleField.update).toHaveBeenCalledOnce();
  expect(db.customModuleField.delete).not.toHaveBeenCalled();
});

it('resolves nested formula references case-insensitively and ignores quoted text', async () => {
  const { db, remove } = setup();
  const formula = { type: 'FORMULA', apiName: 'total', moduleId: 'm' };
  db.customModuleField.findMany.mockResolvedValue([{ ...formula, formula: 'IF(active, -AMOUNT * 2, 0)' }]);
  await expect(remove()).rejects.toThrow(/formula total/);
  db.customModuleField.findMany.mockResolvedValue([{ ...formula, formula: 'IF(active, "amount", subtotal)' }]);
  await remove();
  expect(db.customModuleField.delete).toHaveBeenCalledOnce();
});

it.each([{ childField: 'amount' }, { linkField: 'amount' }, { filter: { amount: 1 } }])(
  'protects rollup references %o', async config => {
    const { db, remove } = setup();
    db.customModuleField.findMany.mockResolvedValue([{
      moduleId: 'parent', type: 'ROLLUP', apiName: 'total',
      options: { rollup: { childModule: 'lines', function: 'SUM', linkField: 'order', childField: 'price', ...config } },
    }]);
    await expect(remove()).rejects.toThrow(/rollup total/);
    expect(db.customModuleField.delete).not.toHaveBeenCalled();
  },
);

it('identifies layout, related list and shared view dependencies', async () => {
  const { db, remove } = setup();
  db.customModuleLayout.findMany.mockResolvedValueOnce([{ name: 'Sales', sections: [{ fields: ['amount'] }] }]);
  db.relatedListConfig.findFirst.mockResolvedValueOnce({ name: 'Lines' });
  db.customColumnView.findFirst.mockResolvedValueOnce({ name: 'Team' });
  await expect(remove()).rejects.toThrow(/layout Sales/);
  await expect(remove()).rejects.toThrow(/related list Lines/);
  await expect(remove()).rejects.toThrow(/shared view Team/);
  expect(db.customModuleField.delete).not.toHaveBeenCalled();
});

it('never cascades record deletion and blocks inbound lookups', async () => {
  const { db, service } = setup();
  db.customRecord.findFirst.mockResolvedValueOnce({ id: 'record' });
  db.customModuleField.findMany.mockResolvedValueOnce([{ moduleId: 'other', type: 'LOOKUP', lookupModule: 'm', apiName: 'line' }]);
  await expect(service.deleteModule('tenant', 'm')).rejects.toThrow(/contains records/);
  await expect(service.deleteModule('tenant', 'm')).rejects.toThrow(/lookup line/);
  expect(db.customModuleField.deleteMany).not.toHaveBeenCalled();
  await service.deleteModule('tenant', 'm');
  expect(db.customModule.delete).toHaveBeenCalledOnce();
  expect(db.customRecord.deleteMany).not.toHaveBeenCalled();
});

it.each(['DRY_RUN', 'APPLY'] as const)('checks overwrite import in %s', async mode => {
  const { db } = setup();
  db.customModuleField.findMany.mockResolvedValue([field]);
  db.customRecord.findFirst.mockResolvedValue({ id: 'record' });
  const bundle = { version: '1.0', entities: { customModules: [
    { ...moduleRow, fields: [{ ...field, type: 'TEXT' }] },
  ] } };
  await expect(createConfigService(db as never).importConfig('tenant', {
    mode, conflict: 'OVERWRITE', bundle: bundle as never,
  })).rejects.toThrow(/saved values/);
  expect(db.customModuleField.update).not.toHaveBeenCalled();
});

it('protects multi-lookup references on module deletion and changing the target of a populated field', async () => {
  const { db, service } = setup();
  const link = { ...field, type: 'MULTILOOKUP', lookupModule: 'lines' };
  db.customModuleField.findMany.mockResolvedValueOnce([{ ...link, moduleId: 'other' }]);
  await expect(service.deleteModule('tenant', 'm')).rejects.toThrow(/lookup amount/);
  db.customModuleField.findFirst.mockResolvedValueOnce(link);
  db.customRecord.findFirst.mockResolvedValueOnce({ id: 'r' });
  await expect(service.updateField('tenant', 'm', 'f', { lookupModule: 'accounts' })).rejects.toThrow(/saved values/);
  expect(db.customModuleField.update).not.toHaveBeenCalled();
});

it('validates the schema and writes records inside one serializable transaction per request', async () => {
  const updatedAt = new Date();
  const tx = {
    customModule: { findFirst: vi.fn().mockResolvedValue(moduleRow) },
    customModuleField: { findMany: vi.fn().mockResolvedValue([field]) },
    customRecord: {
      findFirst: vi.fn().mockResolvedValue({ id: 'r', updatedAt, data: { amount: 1 } }),
      create: vi.fn(), update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const db = { $transaction: vi.fn(async fn => fn(tx)) };
  const records = createCustomRecordsService(db as never);
  await records.createRecord('tenant', 'm', { amount: 1 });
  await records.updateRecord('tenant', 'm', 'r', { amount: 2 });
  await records.correctRecords('tenant', 'm', undefined, {
    field: 'amount', value: 3, preview: false, rows: [{ id: 'r', updatedAt: updatedAt.toISOString() }],
  });
  expect(tx.customRecord.create).toHaveBeenCalledOnce();
  expect(tx.customRecord.update).toHaveBeenCalledOnce();
  expect(tx.customRecord.updateMany).toHaveBeenCalledOnce();
  expect(db.$transaction).toHaveBeenCalledTimes(3);
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  tx.customModuleField.findMany.mockResolvedValueOnce([]);
  await expect(records.createRecord('tenant', 'm', { amount: 3 })).rejects.toThrow(/Unknown field/);
  expect(tx.customRecord.create).toHaveBeenCalledOnce();
  db.$transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('serialization conflict', {
    code: 'P2034', clientVersion: 'test',
  }));
  await expect(records.updateRecord('tenant', 'm', 'r', { amount: 3 })).rejects.toMatchObject({
    code: 'CONFLICT', message: 'The record or schema changed. Reload and retry.',
  });
});

it.each(['PICKLIST', 'MULTISELECT'])('prevents %s options from orphaning tenant records', async type => {
  const { db, service } = setup();
  db.customModuleField.findFirst.mockResolvedValue({ ...field, type, options: ['Draft', 'Final'] });
  db.$queryRaw.mockResolvedValueOnce([{ found: 1 }]).mockResolvedValueOnce([]);
  const remove = () => service.updateField('tenant', 'm', 'f', { options: ['Final'] });
  await expect(remove()).rejects.toThrow(/archived records/);
  expect(db.customModuleField.update).not.toHaveBeenCalled();
  expect(db.$queryRaw.mock.calls[0]?.slice(1)).toEqual(['tenant', 'm', 'amount', 'amount', '["Final"]']);
  await remove();
  expect(db.customModuleField.update).toHaveBeenCalledOnce();
});

it('preserves restrictions and default choices while allowing labels and additions', async () => {
  const { db, service } = setup();
  db.customModuleField.findFirst.mockResolvedValue({
    ...field, type: 'MULTISELECT', options: ['Draft', 'Final'], defaultValue: ['Draft', 'Final'],
  });
  const set = (options: unknown) => service.updateField('tenant', 'm', 'f', { options });
  await expect(set([])).rejects.toThrow(/retain value restrictions/);
  await expect(set([{ label: 'Final' }])).rejects.toThrow(/default/);
  expect(db.customModuleField.update).not.toHaveBeenCalled();
  await set([{ value: 'Final', label: 'Approved' }, 'Draft', 'New']);
  expect(db.customModuleField.update).toHaveBeenCalledOnce();
  expect(db.$queryRaw).not.toHaveBeenCalled();
});

it.each(['DRY_RUN', 'APPLY'] as const)('blocks unsafe option changes in %s', async mode => {
  const { db } = setup();
  const pick = { ...field, type: 'PICKLIST', options: ['Draft', 'Final'] };
  db.customModuleField.findMany.mockResolvedValue([pick]);
  db.$queryRaw.mockResolvedValue([{ found: 1 }]);
  const bundle = { version: '1.0', entities: { customModules: [
    { ...moduleRow, fields: [{ ...pick, options: ['Final'] }] },
  ] } };
  await expect(createConfigService(db as never).importConfig('tenant', {
    mode, conflict: 'OVERWRITE', bundle: bundle as never,
  })).rejects.toThrow(/Migrate saved choices/);
  expect(db.customModuleField.update).not.toHaveBeenCalled();
});
