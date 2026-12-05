import { info, notice, warning } from '@actions/core';
import { type DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  type HeldStatus,
  isConditionalCheckFailed,
  recordFailure,
  releaseState,
  StateItem,
  stateKey,
} from '@monotonix/dynamodb-common';
import { Job } from '@monotonix/schema';

type runPostParam = {
  docClient: DynamoDBDocumentClient;
  table: string;
  job: Job;
  acquired: boolean;
  jobStatus: 'success' | 'failure' | 'cancelled';
  runId: string;
  now: number;
  ttl: number;
};
export const runPost = async ({
  docClient,
  table,
  job,
  acquired,
  jobStatus,
  runId,
  now,
  ttl,
}: runPostParam): Promise<void> => {
  try {
    if (acquired && jobStatus === 'success') {
      await putSuccessState({ docClient, table, job, ttl });
    }
    // Recorded before the release, so a run that evaluates the job after this
    // build has finished sees this failure.
    if (
      acquired &&
      jobStatus === 'failure' &&
      job.context.last_commit.timestamp !== 0
    ) {
      await recordFailureState({ docClient, table, job, now, ttl });
    }
  } finally {
    for (const heldStatus of ['running', 'claimed'] as const) {
      await releaseHeldState({ docClient, table, job, runId, heldStatus });
    }
  }
};

const putSuccessState = async ({
  docClient,
  table,
  job,
  ttl,
}: Pick<runPostParam, 'docClient' | 'table' | 'job' | 'ttl'>) => {
  const item: StateItem = {
    ...stateKey(job, 'success'),
    appPath: job.context.app_path,
    jobKey: job.context.job_key,
    jobStatus: 'success',
    commitTs: job.context.last_commit.timestamp,
    commitHash: job.context.last_commit.hash,
    ttl,
  };
  try {
    await docClient.send(
      new PutCommand({
        TableName: table,
        Item: item,
        ConditionExpression:
          'attribute_not_exists(commitTs) OR commitTs < :newCommitTs',
        ExpressionAttributeValues: {
          ':newCommitTs': job.context.last_commit.timestamp,
        },
      }),
    );
  } catch (err) {
    if (!isConditionalCheckFailed(err)) {
      throw err;
    }
    notice(
      `${job.context.label}: A newer or the same commit is already in success state`,
    );
  }
};

const recordFailureState = async (
  params: Pick<runPostParam, 'docClient' | 'table' | 'job' | 'now' | 'ttl'>,
) => {
  const { job } = params;
  const result = await recordFailure(params);
  if (result.recorded) {
    info(
      `${job.context.label}: Recorded failure ${result.state.failureCount} of commit ${job.context.last_commit.hash}`,
    );
  } else if (result.reason === 'newer-commit') {
    info(
      `${job.context.label}: Did not record the failure because the failure state already counts newer commit ${result.current?.commitHash}`,
    );
  } else {
    warning(
      `${job.context.label}: Could not record the failure of commit ${job.context.last_commit.hash} because other runs kept changing it`,
    );
  }
};

const releaseHeldState = async ({
  docClient,
  table,
  job,
  runId,
  heldStatus,
}: Pick<runPostParam, 'docClient' | 'table' | 'job' | 'runId'> & {
  heldStatus: HeldStatus;
}) => {
  try {
    const released = await releaseState({
      docClient,
      table,
      job,
      jobStatus: heldStatus,
      runId,
    });
    if (!released) {
      info(
        `${job.context.label}: Left the ${heldStatus} state in place because this run does not hold it`,
      );
    }
  } catch (err) {
    console.error(`Failed to delete ${heldStatus} state: ${err}`);
  }
};
