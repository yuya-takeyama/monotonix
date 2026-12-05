import { getInput, getState, setFailed } from '@actions/core';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getRunId, parseDuration } from '@monotonix/dynamodb-common';
import { JobSchema } from '@monotonix/schema';
import { runPost } from './runPost';
import { ACQUIRED_STATE, getAwsCredentialsFromState } from './utils';

(async () => {
  try {
    const table = getInput('dynamodb-table');
    const region = getInput('dynamodb-region');
    const jobJson = getInput('job');
    const job = JobSchema.parse(JSON.parse(jobJson));
    const jobStatus = getInput('job-status');
    if (
      jobStatus !== 'success' &&
      jobStatus !== 'failure' &&
      jobStatus !== 'cancelled'
    ) {
      throw new Error(`Invalid job status: ${jobStatus}`);
    }
    const ttlDuration = parseDuration(getInput('success-ttl'));
    const now = Math.floor(Date.now() / 1000);
    const ttl = now + ttlDuration;

    await runPost({
      docClient: DynamoDBDocumentClient.from(
        new DynamoDBClient({
          region,
          credentials: getAwsCredentialsFromState(),
        }),
      ),
      table,
      job,
      acquired: getState(ACQUIRED_STATE) === 'true',
      jobStatus,
      runId: getRunId(),
      now,
      ttl,
    });
  } catch (error) {
    setFailed(`Action failed with error: ${error}`);
  }
})();
