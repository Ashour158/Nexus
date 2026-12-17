import { vi, type Mock } from 'vitest';

type MockDelegate = Record<
  'findUnique' | 'findFirst' | 'findMany' | 'create' | 'update' | 'upsert' | 'delete' | 'count',
  Mock
>;

export function buildMockPrisma(): {
  activity: MockDelegate & { deleteMany: Mock };
  emailThread: MockDelegate;
  emailMessage: MockDelegate;
  attachment: MockDelegate;
  $transaction: Mock<(ops: unknown[]) => Promise<unknown[]>>;
  $queryRaw: Mock;
} {
  return {
    activity: {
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
    emailThread: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    emailMessage: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    attachment: {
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
