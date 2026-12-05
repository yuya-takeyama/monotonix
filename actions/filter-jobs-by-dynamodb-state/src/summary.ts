import { summary } from '@actions/core';
import { BUILD_HELD_JOB_NOW, type HeldJob, toIsoString } from './run';

// GitHub shows at most 10 annotations of one kind per step, so the summary
// lists every held job.
export const writeHeldSummary = async (held: HeldJob[]) => {
  await summary
    .addHeading('Jobs held after repeated failures', 3)
    .addTable([
      [
        { data: 'Job', header: true },
        { data: 'Commit', header: true },
        { data: 'Failures', header: true },
        { data: 'Tried again after', header: true },
      ],
      ...held.map(({ job, failureCount, retryAt }) => [
        job.context.label,
        job.context.last_commit.hash,
        String(failureCount),
        toIsoString(retryAt),
      ]),
    ])
    .addRaw(
      `A push or scheduled run tries each job again after the time shown. ${BUILD_HELD_JOB_NOW}`,
      true,
    )
    .write();
};
