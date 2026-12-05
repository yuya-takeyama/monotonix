import type { Job } from '@monotonix/schema';
import type { FailureCap } from './failureCap.js';
import type { FailureState, JobStates, RunningState } from './stateItem.js';

export type JobDecision =
  | { kind: 'skip'; reason: 'success' | 'running'; holder?: RunningState }
  | {
      kind: 'hold';
      failureCount: number;
      lastFailedAt: number;
      retryAt: number;
    }
  | { kind: 'claim' };

const isSameCommit = (
  job: Job,
  state: Pick<FailureState, 'commitTs' | 'commitHash'>,
) =>
  state.commitTs === job.context.last_commit.timestamp &&
  state.commitHash === job.context.last_commit.hash;

export const decideJob = ({
  job,
  states: { success, running, failure },
  runId,
  now,
  cap,
  capped,
}: {
  job: Job;
  states: JobStates;
  runId: string;
  now: number;
  cap: FailureCap | undefined;
  capped: boolean;
}): JobDecision => {
  const commitTs = job.context.last_commit.timestamp;
  if (success && success.commitTs >= commitTs) {
    return { kind: 'skip', reason: 'success' };
  }
  if (
    running &&
    running.runId !== runId &&
    (running.commitTs > commitTs ||
      (running.commitTs === commitTs && running.ttl >= now))
  ) {
    return { kind: 'skip', reason: 'running', holder: running };
  }
  if (
    cap &&
    capped &&
    commitTs !== 0 &&
    failure &&
    isSameCommit(job, failure) &&
    failure.failureCount >= cap.maxFailures &&
    now - failure.lastFailedAt < cap.cooldownSeconds
  ) {
    return {
      kind: 'hold',
      failureCount: failure.failureCount,
      lastFailedAt: failure.lastFailedAt,
      retryAt: failure.lastFailedAt + cap.cooldownSeconds,
    };
  }
  return { kind: 'claim' };
};

// The failure state to write after a failure of the job's commit, given the
// one DynamoDB holds. Undefined leaves a newer commit's state alone.
export const nextFailureState = ({
  current,
  job,
  now,
}: {
  current: FailureState | undefined;
  job: Job;
  now: number;
}): FailureState | undefined => {
  const { timestamp: commitTs, hash: commitHash } = job.context.last_commit;
  if (current && current.commitTs > commitTs) {
    return undefined;
  }
  const failureCount =
    current && isSameCommit(job, current) ? current.failureCount + 1 : 1;
  return { commitTs, commitHash, failureCount, lastFailedAt: now };
};
