import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { type DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { Job } from '@monotonix/schema';
import { nextFailureState } from './decision.js';
import {
  type FailureState,
  FailureStateSchema,
  isConditionalCheckFailed,
  type StateItem,
  stateKey,
} from './stateItem.js';

const MAX_ATTEMPTS = 5;

export type RecordFailureResult =
  | { recorded: true; state: FailureState }
  // A newer commit's failures are in the item, so this one is not counted.
  | { recorded: false; reason: 'newer-commit'; current?: FailureState }
  // Other writes won every attempt. Losing a count only delays the hold.
  | { recorded: false; reason: 'contention' };

// Counts a failure of the job's commit with PutItem alone, retrying when
// another run changes the item between the read and the write.
export const recordFailure = async ({
  docClient,
  table,
  job,
  now,
  ttl,
}: {
  docClient: DynamoDBDocumentClient;
  table: string;
  job: Job;
  now: number;
  ttl: number;
}): Promise<RecordFailureResult> => {
  let current: FailureState | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const next = nextFailureState({ current, job, now });
    if (!next) {
      return { recorded: false, reason: 'newer-commit', current };
    }
    const item: StateItem = {
      ...stateKey(job, 'failure'),
      appPath: job.context.app_path,
      jobKey: job.context.job_key,
      jobStatus: 'failure',
      ...next,
      ttl,
    };
    const values = {
      ':commitTs': next.commitTs,
      ':commitHash': next.commitHash,
    };
    try {
      await docClient.send(
        new PutCommand({
          TableName: table,
          Item: item,
          ...(next.failureCount === 1
            ? {
                ConditionExpression:
                  'attribute_not_exists(commitTs) OR commitTs < :commitTs OR (commitTs = :commitTs AND commitHash <> :commitHash)',
                ExpressionAttributeValues: values,
              }
            : {
                ConditionExpression:
                  'commitTs = :commitTs AND commitHash = :commitHash AND failureCount = :failureCount',
                ExpressionAttributeValues: {
                  ...values,
                  ':failureCount': next.failureCount - 1,
                },
              }),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
      return { recorded: true, state: next };
    } catch (err) {
      if (!isConditionalCheckFailed(err)) {
        throw err;
      }
      current = toFailureState(err.Item);
    }
  }
  return { recorded: false, reason: 'contention' };
};

const toFailureState = (
  item: Record<string, AttributeValue> | undefined,
): FailureState | undefined =>
  item
    ? FailureStateSchema.parse({
        commitTs: Number(item.commitTs?.N),
        commitHash: item.commitHash?.S,
        failureCount: Number(item.failureCount?.N),
        lastFailedAt: Number(item.lastFailedAt?.N),
      })
    : undefined;
