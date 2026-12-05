import { info, notice, warning } from '@actions/core';
import {
  type DynamoDBDocumentClient,
  QueryCommand,
  type QueryCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import {
  acquireState,
  decideJob,
  type FailureCap,
  isJobStatus,
  type JobStates,
  StateItemSchema,
} from '@monotonix/dynamodb-common';
import type { Job, Jobs } from '@monotonix/schema';

export type HeldJob = {
  job: Job;
  failureCount: number;
  lastFailedAt: number;
  retryAt: number;
};

export const BUILD_HELD_JOB_NOW =
  '"Re-run all jobs" or a manual run builds it now. "Re-run failed jobs" does not.';

type runParam = {
  docClient: DynamoDBDocumentClient;
  table: string;
  jobs: Jobs;
  runId: string;
  now: number;
  ttlSeconds: number;
  cap: FailureCap | undefined;
  capped: boolean;
};
export const run = async ({
  docClient,
  table,
  jobs,
  runId,
  now,
  ttlSeconds,
  cap,
  capped,
}: runParam): Promise<{ jobs: Jobs; held: HeldJob[] }> => {
  const firstJob = jobs[0];

  if (!firstJob) {
    return { jobs, held: [] };
  }

  const states = toStates(
    await queryAll(docClient, table, `STATE#${firstJob.context.dedupe_key}`),
  );

  const held: HeldJob[] = [];
  const unfinishedJobs = jobs.filter(job => {
    const decision = decideJob({
      job,
      states: states.get(jobStatesKey(job)) ?? {},
      runId,
      now,
      cap,
      capped,
    });
    const prefix = `${job.context.label}: ${job.context.last_commit.hash}`;
    if (decision.kind === 'claim') {
      return true;
    }
    if (decision.kind === 'skip') {
      info(
        decision.reason === 'success'
          ? `${prefix}: Skip: Job is already in success state`
          : `${prefix}: Skip: Job is already running in run ${decision.holder?.runId ?? '(unknown)'} for commit ${decision.holder?.commitHash}`,
      );
      return false;
    }
    const { failureCount, lastFailedAt, retryAt } = decision;
    held.push({ job, failureCount, lastFailedAt, retryAt });
    notice(
      `${prefix}: Held: Job has failed ${failureCount} times on this commit. A push or scheduled run tries it again after ${toIsoString(retryAt)}. ${BUILD_HELD_JOB_NOW}`,
    );
    return false;
  });

  const claimedJobs = await Promise.all(
    unfinishedJobs.map(async job => {
      const claim = await acquireState({
        docClient,
        table,
        job,
        jobStatus: 'claimed',
        runId,
        now,
        ttlSeconds,
      });
      if (!claim.acquired) {
        info(
          `${job.context.label}: ${job.context.last_commit.hash}: Skip: Job is already claimed by run ${claim.holder.runId ?? '(unknown)'} for commit ${claim.holder.commitHash ?? '(unknown)'}`,
        );
        return undefined;
      }
      return job;
    }),
  );

  return { jobs: claimedJobs.filter(job => job !== undefined), held };
};

export const toIsoString = (epochSeconds: number) =>
  new Date(epochSeconds * 1000).toISOString();

const queryAll = async (
  docClient: DynamoDBDocumentClient,
  table: string,
  pk: string,
) => {
  const items: NonNullable<QueryCommandOutput['Items']> = [];
  let exclusiveStartKey: QueryCommandOutput['LastEvaluatedKey'];
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: table,
        ConsistentRead: true,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(res.Items ?? []));
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
};

const jobStatesKey = (job: Job) =>
  `${job.context.app_path}#${job.context.job_key}`;

const toStates = (items: Record<string, unknown>[]) => {
  const states = new Map<string, JobStates>();

  for (const item of items) {
    // An item that a later version writes is not this version's to read.
    if (typeof item.jobStatus === 'string' && !isJobStatus(item.jobStatus)) {
      continue;
    }
    const result = StateItemSchema.safeParse(item);
    if (!result.success) {
      warning(
        `Failed to parse state item: ${result.error}: ${JSON.stringify(item)}`,
      );
      continue;
    }
    const key = `${result.data.appPath}#${result.data.jobKey}`;
    const jobStates = states.get(key) ?? {};
    switch (result.data.jobStatus) {
      case 'success':
        jobStates.success = result.data;
        break;
      case 'running':
        jobStates.running = result.data;
        break;
      case 'failure':
        jobStates.failure = result.data;
        break;
    }
    states.set(key, jobStates);
  }

  return states;
};
