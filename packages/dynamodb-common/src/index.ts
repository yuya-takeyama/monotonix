import {
  DeleteCommand,
  type DynamoDBDocumentClient,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Job } from '@monotonix/schema';
import {
  type HeldStatus,
  isConditionalCheckFailed,
  type RunningState,
  type StateItem,
  stateKey,
} from './stateItem.js';

export * from './decision.js';
export * from './duration.js';
export * from './failureCap.js';
export * from './recordFailure.js';
export * from './stateItem.js';

export const getRunId = (env: NodeJS.ProcessEnv = process.env): string => {
  const runId = env.GITHUB_RUN_ID;
  if (!runId) {
    throw new Error('env $GITHUB_RUN_ID is required');
  }
  return runId;
};

export type AcquireResult =
  | { acquired: true }
  | {
      acquired: false;
      holder: Partial<Pick<RunningState, 'runId' | 'commitHash' | 'commitTs'>>;
    };

type HeldStateParams = {
  docClient: DynamoDBDocumentClient;
  table: string;
  job: Job;
  jobStatus: HeldStatus;
  runId: string;
};

export const acquireState = async ({
  docClient,
  table,
  job,
  jobStatus,
  runId,
  now,
  ttlSeconds,
}: HeldStateParams & {
  now: number;
  ttlSeconds: number;
}): Promise<AcquireResult> => {
  const item: StateItem = {
    ...stateKey(job, jobStatus),
    appPath: job.context.app_path,
    jobKey: job.context.job_key,
    jobStatus,
    commitTs: job.context.last_commit.timestamp,
    commitHash: job.context.last_commit.hash,
    runId,
    ttl: now + ttlSeconds,
  };
  try {
    await docClient.send(
      new PutCommand({
        TableName: table,
        Item: item,
        // DynamoDB TTL deletes expired items lazily, so an expired item can
        // still be in the table. It gives way to the same or a newer commit.
        ConditionExpression:
          'attribute_not_exists(commitTs) OR commitTs < :commitTs OR runId = :runId OR (#ttl < :now AND commitTs <= :commitTs)',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':commitTs': item.commitTs,
          ':runId': runId,
          ':now': now,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
    return { acquired: true };
  } catch (err) {
    if (!isConditionalCheckFailed(err)) {
      throw err;
    }
    const held = err.Item;
    return {
      acquired: false,
      holder: {
        runId: held?.runId?.S,
        commitHash: held?.commitHash?.S,
        commitTs: held?.commitTs?.N ? Number(held.commitTs.N) : undefined,
      },
    };
  }
};

// Returns false when another run holds the item or it is already gone.
export const releaseState = async ({
  docClient,
  table,
  job,
  jobStatus,
  runId,
}: HeldStateParams): Promise<boolean> => {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: table,
        Key: stateKey(job, jobStatus),
        ConditionExpression: 'runId = :runId',
        ExpressionAttributeValues: { ':runId': runId },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      return false;
    }
    throw err;
  }
};
