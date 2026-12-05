import { describe, expect, test } from 'vitest';
import {
  decideJob,
  type FailureCap,
  type JobStates,
  nextFailureState,
} from './index';
import { buildJob } from './testing';

const now = 1_800_000_000;
const cap: FailureCap = { maxFailures: 3, cooldownSeconds: 7200 };
const job = buildJob({ commitTs: 1_700_000_000, commitHash: 'aaa' });

const decide = (
  states: JobStates,
  overrides: Partial<Parameters<typeof decideJob>[0]> = {},
) =>
  decideJob({
    job,
    states,
    runId: 'run-b',
    now,
    cap,
    capped: true,
    ...overrides,
  });

const failure = (
  overrides: Partial<NonNullable<JobStates['failure']>> = {},
) => ({
  commitTs: 1_700_000_000,
  commitHash: 'aaa',
  failureCount: 3,
  lastFailedAt: now - 60,
  ...overrides,
});

describe('decideJob', () => {
  test('claims a job with no states', () => {
    expect(decide({})).toEqual({ kind: 'claim' });
  });

  test('skips a job whose commit or a newer one is in success state', () => {
    expect(decide({ success: { commitTs: 1_700_000_000 } })).toEqual({
      kind: 'skip',
      reason: 'success',
    });
    expect(decide({ success: { commitTs: 1_700_000_100 } })).toEqual({
      kind: 'skip',
      reason: 'success',
    });
    expect(decide({ success: { commitTs: 1_699_999_900 } })).toEqual({
      kind: 'claim',
    });
  });

  test('skips a job another run is building for the same commit until its running state expires', () => {
    const running = {
      runId: 'run-a',
      commitTs: 1_700_000_000,
      commitHash: 'aaa',
      ttl: now,
    };
    expect(decide({ running })).toEqual({
      kind: 'skip',
      reason: 'running',
      holder: running,
    });
    expect(decide({ running: { ...running, ttl: now - 1 } })).toEqual({
      kind: 'claim',
    });
    expect(decide({ running }, { runId: 'run-a' })).toEqual({
      kind: 'claim',
    });
  });

  test('skips a job another run is building for a newer commit, even after its running state expired', () => {
    const running = {
      runId: 'run-a',
      commitTs: 1_700_000_100,
      commitHash: 'bbb',
      ttl: now - 1,
    };
    expect(decide({ running })).toEqual({
      kind: 'skip',
      reason: 'running',
      holder: running,
    });
    expect(
      decide({ running: { ...running, commitTs: 1_699_999_900 } }),
    ).toEqual({ kind: 'claim' });
  });

  test('holds a job that failed max-failures times on its commit until the cooldown passes', () => {
    expect(decide({ failure: failure() })).toEqual({
      kind: 'hold',
      failureCount: 3,
      lastFailedAt: now - 60,
      retryAt: now - 60 + 7200,
    });
    expect(decide({ failure: failure({ failureCount: 4 }) })).toMatchObject({
      kind: 'hold',
      failureCount: 4,
    });
    expect(decide({ failure: failure({ lastFailedAt: now - 7199 }) })).toEqual(
      expect.objectContaining({ kind: 'hold', retryAt: now + 1 }),
    );
  });

  test('claims a job once the cooldown has passed since its last failure', () => {
    expect(decide({ failure: failure({ lastFailedAt: now - 7200 }) })).toEqual({
      kind: 'claim',
    });
  });

  test('claims a job that failed fewer than max-failures times', () => {
    expect(decide({ failure: failure({ failureCount: 2 }) })).toEqual({
      kind: 'claim',
    });
  });

  test('claims a job whose failure state is for another commit', () => {
    expect(decide({ failure: failure({ commitTs: 1_699_999_900 }) })).toEqual({
      kind: 'claim',
    });
    expect(decide({ failure: failure({ commitHash: 'bbb' }) })).toEqual({
      kind: 'claim',
    });
  });

  test('claims a held job in an uncapped run or without a cap', () => {
    expect(decide({ failure: failure() }, { capped: false })).toEqual({
      kind: 'claim',
    });
    expect(decide({ failure: failure() }, { cap: undefined })).toEqual({
      kind: 'claim',
    });
  });

  test('never holds a job whose commit is unknown', () => {
    const unknown = buildJob({ commitTs: 0, commitHash: '' });
    expect(
      decide(
        { failure: failure({ commitTs: 0, commitHash: '' }) },
        { job: unknown },
      ),
    ).toEqual({ kind: 'claim' });
  });

  test('checks success before running before the cap', () => {
    const running = {
      runId: 'run-a',
      commitTs: 1_700_000_000,
      commitHash: 'aaa',
      ttl: now + 60,
    };
    expect(
      decide({
        success: { commitTs: 1_700_000_000 },
        running,
        failure: failure(),
      }),
    ).toMatchObject({ kind: 'skip', reason: 'success' });
    expect(decide({ running, failure: failure() })).toMatchObject({
      kind: 'skip',
      reason: 'running',
    });
  });
});

describe('nextFailureState', () => {
  const next = (current: JobStates['failure']) =>
    nextFailureState({ current, job, now });

  test('starts the count at 1 when there is no failure state', () => {
    expect(next(undefined)).toEqual({
      commitTs: 1_700_000_000,
      commitHash: 'aaa',
      failureCount: 1,
      lastFailedAt: now,
    });
  });

  test('adds one to the count of the same commit and moves the last failure time', () => {
    expect(next(failure({ failureCount: 2, lastFailedAt: 1 }))).toEqual({
      commitTs: 1_700_000_000,
      commitHash: 'aaa',
      failureCount: 3,
      lastFailedAt: now,
    });
  });

  test('starts over for a newer commit, including one with the same timestamp and another hash', () => {
    const fresh = {
      commitTs: 1_700_000_000,
      commitHash: 'aaa',
      failureCount: 1,
      lastFailedAt: now,
    };
    expect(
      next(failure({ commitTs: 1_699_999_900, commitHash: 'old' })),
    ).toEqual(fresh);
    expect(next(failure({ commitHash: 'bbb' }))).toEqual(fresh);
  });

  test('leaves the failure state of a newer commit alone', () => {
    expect(
      next(failure({ commitTs: 1_700_000_100, commitHash: 'new' })),
    ).toBeUndefined();
  });
});
