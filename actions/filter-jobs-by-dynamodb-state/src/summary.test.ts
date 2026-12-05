import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildJob } from '@monotonix/dynamodb-common/testing';
import { afterEach, expect, test } from 'vitest';
import { writeHeldSummary } from './summary';

const original = process.env.GITHUB_STEP_SUMMARY;

afterEach(() => {
  process.env.GITHUB_STEP_SUMMARY = original;
});

test('writes a table of held jobs and how to build them now to the step summary', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'summary-')), 'summary.md');
  writeFileSync(file, '');
  process.env.GITHUB_STEP_SUMMARY = file;

  await writeHeldSummary([
    {
      job: buildJob({ jobKey: 'build_prd', commitHash: 'aaa' }),
      failureCount: 3,
      lastFailedAt: 1_800_000_000,
      retryAt: 1_800_007_200,
    },
    {
      job: buildJob({ jobKey: 'build_dev', commitHash: 'aaa' }),
      failureCount: 4,
      lastFailedAt: 1_800_000_060,
      retryAt: 1_800_007_260,
    },
  ]);

  const written = readFileSync(file, 'utf8');
  expect(written).toContain(
    '<td>apps/web / build_prd</td><td>aaa</td><td>3</td><td>2027-01-15T10:00:00.000Z</td>',
  );
  expect(written).toContain(
    '<td>apps/web / build_dev</td><td>aaa</td><td>4</td><td>2027-01-15T10:01:00.000Z</td>',
  );
  expect(written).toContain('Re-run all jobs');
});
