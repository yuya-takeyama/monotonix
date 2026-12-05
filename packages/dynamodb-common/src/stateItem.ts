import type { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import type { Job } from '@monotonix/schema';
import { z } from 'zod';

const itemFields = {
  pk: z.string(),
  sk: z.string(),
  appPath: z.string(),
  jobKey: z.string(),
  commitTs: z.number(),
  commitHash: z.string(),
  ttl: z.number(),
};

const heldItemFields = { ...itemFields, runId: z.string().optional() };

const failureFields = {
  failureCount: z.number().int().positive(),
  lastFailedAt: z.number(),
};

// The part of a failure item that counts the failures of one commit.
export const FailureStateSchema = z.object({
  commitTs: itemFields.commitTs,
  commitHash: itemFields.commitHash,
  ...failureFields,
});

export const StateItemSchema = z.discriminatedUnion('jobStatus', [
  z.object({ ...heldItemFields, jobStatus: z.literal('claimed') }),
  z.object({ ...heldItemFields, jobStatus: z.literal('running') }),
  z.object({ ...heldItemFields, jobStatus: z.literal('success') }),
  z.object({
    ...itemFields,
    jobStatus: z.literal('failure'),
    ...failureFields,
  }),
]);

export type StateItem = z.infer<typeof StateItemSchema>;

export type JobStatus = StateItem['jobStatus'];

export const isJobStatus = (value: unknown): value is JobStatus =>
  StateItemSchema.options.some(o => o.shape.jobStatus.value === value);

export type HeldStatus = 'claimed' | 'running';

type ItemOf<S extends JobStatus> = Extract<StateItem, { jobStatus: S }>;

export type RunningState = Pick<
  ItemOf<'running'>,
  'commitTs' | 'commitHash' | 'runId' | 'ttl'
>;

export type FailureState = z.infer<typeof FailureStateSchema>;

// The items of one job that decide whether a run builds it.
export type JobStates = {
  success?: Pick<ItemOf<'success'>, 'commitTs'>;
  running?: RunningState;
  failure?: FailureState;
};

export const stateKey = (job: Job, jobStatus: StateItem['jobStatus']) => ({
  pk: `STATE#${job.context.dedupe_key}`,
  sk: `${job.context.app_path}#${job.context.job_key}#${jobStatus}`,
});

// Matched by name so a second bundled copy of the SDK cannot defeat instanceof.
export const isConditionalCheckFailed = (
  err: unknown,
): err is ConditionalCheckFailedException =>
  err instanceof Error && err.name === 'ConditionalCheckFailedException';
