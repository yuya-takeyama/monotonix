import { describe, expect, test } from 'vitest';
import { isCappedRun, parseFailureCap } from './index';

describe('parseFailureCap', () => {
  test('returns no cap when both inputs are empty', () => {
    expect(parseFailureCap('', '')).toBeUndefined();
  });

  test('uses a cooldown of 2h when only max-failures is set', () => {
    expect(parseFailureCap('3', '')).toEqual({
      maxFailures: 3,
      cooldownSeconds: 7200,
    });
  });

  test('uses both inputs when both are set', () => {
    expect(parseFailureCap('1', '1h30m')).toEqual({
      maxFailures: 1,
      cooldownSeconds: 5400,
    });
  });

  test('rejects failure-cooldown without max-failures', () => {
    expect(() => parseFailureCap('', '2h')).toThrow(/max-failures/);
  });

  test.each(['0', '-1', '1.5', 'abc', '3x', '99999999999999999999'])(
    'rejects max-failures %s and says to leave it empty for no cap',
    input => {
      expect(() => parseFailureCap(input, '')).toThrow(/empty/);
    },
  );

  test.each(['0s', '0h0m', '2x', 'abc'])(
    'rejects failure-cooldown %s',
    input => {
      expect(() => parseFailureCap('3', input)).toThrow();
    },
  );
});

describe('isCappedRun', () => {
  test.each([
    ['push', '1', true],
    ['schedule', '1', true],
    ['push', '2', false],
    ['schedule', '3', false],
    ['pull_request', '1', false],
    ['pull_request_target', '1', false],
    ['workflow_dispatch', '1', false],
    ['repository_dispatch', '1', false],
    ['push', undefined, false],
    [undefined, '1', false],
  ])('event %s, attempt %s: %s', (event, attempt, expected) => {
    expect(
      isCappedRun({ GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: attempt }),
    ).toBe(expected);
  });
});
