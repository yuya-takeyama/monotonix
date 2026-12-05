import {
  DeleteCommand,
  type DynamoDBDocumentClient,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Job } from '@monotonix/schema';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { recordFailure, stateKey } from './index';
import { buildJob, createTestTable, testEndpoint } from './testing';

describe.skipIf(!testEndpoint)('recordFailure', () => {
  const now = 1_800_000_000;
  const ttl = now + 86400;
  const job = buildJob({ commitTs: 1_700_000_000, commitHash: 'aaa' });
  const sameTsJob = buildJob({ commitTs: 1_700_000_000, commitHash: 'bbb' });
  const newerJob = buildJob({ commitTs: 1_700_000_100, commitHash: 'ccc' });
  let db: Awaited<ReturnType<typeof createTestTable>>;

  beforeEach(async () => {
    db = await createTestTable();
  });

  afterEach(async () => {
    await db.drop();
  });

  const record = (
    target: Job,
    at = now,
    docClient: DynamoDBDocumentClient = db.docClient,
  ) => recordFailure({ docClient, table: db.table, job: target, now: at, ttl });

  const putFailure = (target: Job, failureCount: number) =>
    db.docClient.send(
      new PutCommand({
        TableName: db.table,
        Item: {
          ...stateKey(target, 'failure'),
          appPath: target.context.app_path,
          jobKey: target.context.job_key,
          jobStatus: 'failure',
          commitTs: target.context.last_commit.timestamp,
          commitHash: target.context.last_commit.hash,
          failureCount,
          lastFailedAt: now - 1000,
          ttl,
        },
      }),
    );

  // Runs one competing write before each PutItem the recorder sends.
  const interleaved = (
    competing: (() => Promise<unknown>)[],
  ): DynamoDBDocumentClient => {
    let attempt = 0;
    return {
      send: async (command: unknown) => {
        if (command instanceof PutCommand) {
          await competing[attempt]?.();
          attempt += 1;
        }
        return db.docClient.send(command as PutCommand);
      },
    } as unknown as DynamoDBDocumentClient;
  };

  test('records the first failure of a commit with count 1', async () => {
    expect(await record(job)).toEqual({
      recorded: true,
      state: {
        commitTs: 1_700_000_000,
        commitHash: 'aaa',
        failureCount: 1,
        lastFailedAt: now,
      },
    });
    expect(await db.getState(job, 'failure')).toEqual({
      ...stateKey(job, 'failure'),
      appPath: 'apps/web',
      jobKey: 'build_prd',
      jobStatus: 'failure',
      commitTs: 1_700_000_000,
      commitHash: 'aaa',
      failureCount: 1,
      lastFailedAt: now,
      ttl,
    });
  });

  test('adds one to the count of the same commit and moves the last failure time', async () => {
    await record(job, now - 60);

    expect(await record(job)).toMatchObject({
      recorded: true,
      state: { failureCount: 2 },
    });
    expect(await db.getState(job, 'failure')).toMatchObject({
      commitHash: 'aaa',
      failureCount: 2,
      lastFailedAt: now,
    });
  });

  test('starts over at 1 for a newer commit', async () => {
    await record(job);
    await record(job);

    await record(newerJob);

    expect(await db.getState(job, 'failure')).toMatchObject({
      commitHash: 'ccc',
      failureCount: 1,
    });
  });

  test('starts over at 1 for a commit with the same timestamp and another hash', async () => {
    await record(job);
    await record(job);

    await record(sameTsJob);

    expect(await db.getState(job, 'failure')).toMatchObject({
      commitHash: 'bbb',
      failureCount: 1,
    });
  });

  test('leaves the count of a newer commit alone when an older commit fails', async () => {
    await record(newerJob, now - 60);
    const before = await db.getState(job, 'failure');

    expect(await record(job)).toEqual({
      recorded: false,
      reason: 'newer-commit',
      current: {
        commitTs: 1_700_000_100,
        commitHash: 'ccc',
        failureCount: 1,
        lastFailedAt: now - 60,
      },
    });
    expect(await db.getState(job, 'failure')).toEqual(before);
  });

  test('counts a failure of the same commit recorded between its attempts', async () => {
    await putFailure(job, 1);
    const docClient = interleaved([async () => {}, () => putFailure(job, 2)]);

    expect(await record(job, now, docClient)).toMatchObject({
      recorded: true,
      state: { failureCount: 3 },
    });
    expect(await db.getState(job, 'failure')).toMatchObject({
      commitHash: 'aaa',
      failureCount: 3,
      lastFailedAt: now,
    });
  });

  test('stops when a newer commit records a failure between its attempts', async () => {
    await putFailure(job, 1);
    const docClient = interleaved([
      async () => {},
      () => putFailure(newerJob, 1),
    ]);

    expect(await record(job, now, docClient)).toMatchObject({
      recorded: false,
      reason: 'newer-commit',
    });
    expect(await db.getState(job, 'failure')).toMatchObject({
      commitHash: 'ccc',
      failureCount: 1,
      lastFailedAt: now - 1000,
    });
  });

  test('starts over at 1 when the item is deleted between its attempts', async () => {
    await putFailure(job, 1);
    const docClient = interleaved([
      async () => {},
      () =>
        db.docClient.send(
          new DeleteCommand({
            TableName: db.table,
            Key: stateKey(job, 'failure'),
          }),
        ),
    ]);

    expect(await record(job, now, docClient)).toMatchObject({
      recorded: true,
      state: { failureCount: 1 },
    });
    expect(await db.getState(job, 'failure')).toMatchObject({
      commitHash: 'aaa',
      failureCount: 1,
      lastFailedAt: now,
    });
  });

  test('gives up after 5 attempts that all lose to another write', async () => {
    await putFailure(job, 1);
    const docClient = interleaved(
      [2, 3, 4, 5, 6, 7].map(count => () => putFailure(job, count)),
    );

    expect(await record(job, now, docClient)).toEqual({
      recorded: false,
      reason: 'contention',
    });
    expect(await db.getState(job, 'failure')).toMatchObject({
      failureCount: 6,
      lastFailedAt: now - 1000,
    });
  });

  test('rethrows errors other than a failed condition', async () => {
    await expect(
      recordFailure({
        docClient: db.docClient,
        table: `${db.table}-missing`,
        job,
        now,
        ttl,
      }),
    ).rejects.toMatchObject({ name: 'ResourceNotFoundException' });
  });
});
