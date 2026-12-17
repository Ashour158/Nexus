import { vi, type Mock } from 'vitest';

type MockDelegate = Record<
  'findUnique' | 'findFirst' | 'findMany' | 'create' | 'update' | 'upsert' | 'delete' | 'count',
  Mock
>;

export function buildMockPrisma(): {
  customFieldDefinition: MockDelegate & { deleteMany: Mock };
  fieldPermission: MockDelegate;
  validationRule: MockDelegate;
  fieldChangeLog: MockDelegate;
  duplicateGroup: MockDelegate;
  duplicateRecord: MockDelegate;
  $transaction: Mock<(ops: unknown[]) => Promise<unknown[]>>;
  $queryRaw: Mock;
} {
  return {
    customFieldDefinition: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
    fieldPermission: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    validationRule: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    fieldChangeLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    duplicateGroup: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    duplicateRecord: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops as Promise<unknown>[])),
    $queryRaw: vi.fn(),
  };
}
