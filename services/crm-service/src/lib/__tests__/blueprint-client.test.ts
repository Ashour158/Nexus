import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessRuleError } from '@nexus/service-utils';

const { blueprintPost } = vi.hoisted(() => ({
  blueprintPost: vi.fn(),
}));

vi.mock('@nexus/service-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nexus/service-utils')>();
  return {
    ...actual,
    createHttpClient: () => ({ post: blueprintPost }),
  };
});

import { assertValidStageTransition } from '../blueprint-client.js';

describe('blueprint transition client', () => {
  const saved = process.env.INTERNAL_SERVICE_TOKEN;

  beforeEach(() => {
    // The client now refuses to send an empty token, so a configured value is part of the
    // fixture rather than something the environment happens to provide.
    process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token';
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = saved;
    blueprintPost.mockReset();
  });

  it('fails closed when blueprint validation service is unavailable', async () => {
    blueprintPost.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(
      assertValidStageTransition('tenant_1', 'pipeline_1', 'stage_1', 'stage_2', {
        amount: 1000,
        linkedContacts: [],
        completedActivityTypes: [],
      })
    ).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('refuses to call blueprint-service at all when the internal token is not configured', async () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;

    await expect(
      assertValidStageTransition('tenant_1', 'pipeline_1', 'stage_1', 'stage_2', {
        amount: 1000,
        linkedContacts: [],
        completedActivityTypes: [],
      })
    ).rejects.toThrow(/INTERNAL_SERVICE_TOKEN is not set/);

    // The point: no request left the process. An unconfigured service must not send an empty
    // header and let the receiver decide what an empty credential means.
    expect(blueprintPost).not.toHaveBeenCalled();
  });
});
