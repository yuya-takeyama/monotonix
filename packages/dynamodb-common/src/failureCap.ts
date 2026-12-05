import { parseDuration } from './duration.js';

export type FailureCap = { maxFailures: number; cooldownSeconds: number };

const DEFAULT_COOLDOWN_SECONDS = 2 * 60 * 60;

// Returns undefined for no cap, which keeps the filter's behaviour unchanged.
export const parseFailureCap = (
  maxFailuresInput: string,
  cooldownInput: string,
): FailureCap | undefined => {
  if (maxFailuresInput === '') {
    if (cooldownInput !== '') {
      throw new Error(
        'failure-cooldown is set without max-failures. Set max-failures to hold jobs that keep failing, or leave failure-cooldown empty',
      );
    }
    return undefined;
  }
  const maxFailures = Number(maxFailuresInput);
  if (
    !/^\d+$/.test(maxFailuresInput) ||
    !Number.isSafeInteger(maxFailures) ||
    maxFailures < 1
  ) {
    throw new Error(
      `max-failures must be a positive integer, got "${maxFailuresInput}". Leave it empty for no cap`,
    );
  }
  if (cooldownInput === '') {
    return { maxFailures, cooldownSeconds: DEFAULT_COOLDOWN_SECONDS };
  }
  const cooldownSeconds = parseDuration(cooldownInput);
  if (cooldownSeconds <= 0) {
    throw new Error(
      `failure-cooldown must be longer than zero, got "${cooldownInput}"`,
    );
  }
  return { maxFailures, cooldownSeconds };
};

// Only the first attempt of a push or scheduled run holds jobs. Pull requests,
// manual runs and re-runs always build.
export const isCappedRun = (env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.GITHUB_EVENT_NAME === 'push' || env.GITHUB_EVENT_NAME === 'schedule') &&
  env.GITHUB_RUN_ATTEMPT === '1';
