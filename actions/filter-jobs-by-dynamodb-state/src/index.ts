import {
  exportVariable,
  getInput,
  setFailed,
  setOutput,
  warning,
} from '@actions/core';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  getRunId,
  isCappedRun,
  parseDuration,
  parseFailureCap,
} from '@monotonix/dynamodb-common';
import { JobsSchema } from '@monotonix/schema';
import { publishJobsResult, readJobsJsonInput } from '@monotonix/utils';
import { run } from './run';
import { writeHeldSummary } from './summary';

(async () => {
  try {
    const table = getInput('dynamodb-table');
    const region = getInput('dynamodb-region');
    const jobsJson = readJobsJsonInput({
      jobs: getInput('jobs'),
      jobsFile: getInput('jobs-file'),
    });
    if (!jobsJson) {
      throw new Error(
        'Input jobs, input jobs-file, env $MONOTONIX_JOBS_FILE, or env $MONOTONIX_JOBS is required',
      );
    }
    const jobs = JobsSchema.parse(JSON.parse(jobsJson));
    const ttlSeconds = parseDuration(getInput('claim-ttl'));
    const cap = parseFailureCap(
      getInput('max-failures'),
      getInput('failure-cooldown'),
    );
    const runId = getRunId();

    const { jobs: result, held } = await run({
      docClient: DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
      table,
      jobs,
      runId,
      now: Math.floor(Date.now() / 1000),
      ttlSeconds,
      cap,
      capped: isCappedRun(),
    });

    if (held.length > 0) {
      await writeHeldSummary(held);
    }
    publishJobsResult({
      result,
      core: { setOutput, exportVariable, warning },
    });
  } catch (error) {
    console.error(error);
    setFailed(`Action failed with error: ${error}`);
  }
})();
