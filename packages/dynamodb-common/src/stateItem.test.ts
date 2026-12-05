import { describe, expect, test } from 'vitest';
import { StateItemSchema } from './index';

describe('StateItemSchema', () => {
  const base = {
    pk: 'STATE#refs/heads/main',
    appPath: 'apps/web',
    jobKey: 'build_prd',
    commitTs: 1_700_000_000,
    commitHash: 'aaa',
    ttl: 1_800_000_000,
  };

  test('parses a failure item with its count and last failure time', () => {
    const item = {
      ...base,
      sk: 'apps/web#build_prd#failure',
      jobStatus: 'failure',
      failureCount: 2,
      lastFailedAt: 1_750_000_000,
    };
    expect(StateItemSchema.parse(item)).toEqual(item);
  });

  test('rejects a failure item without a positive integer count', () => {
    const item = {
      ...base,
      sk: 'apps/web#build_prd#failure',
      jobStatus: 'failure',
      lastFailedAt: 1_750_000_000,
    };
    expect(StateItemSchema.safeParse(item).success).toBe(false);
    expect(
      StateItemSchema.safeParse({ ...item, failureCount: 0 }).success,
    ).toBe(false);
  });

  test('parses the claimed, running and success items as before', () => {
    for (const jobStatus of ['claimed', 'running', 'success']) {
      const item = {
        ...base,
        sk: `apps/web#build_prd#${jobStatus}`,
        jobStatus,
        runId: 'run-a',
      };
      expect(StateItemSchema.parse(item)).toEqual(item);
    }
  });

  test('rejects an item whose jobStatus it does not know', () => {
    expect(
      StateItemSchema.safeParse({
        ...base,
        sk: 'apps/web#build_prd#paused',
        jobStatus: 'paused',
      }).success,
    ).toBe(false);
  });
});
