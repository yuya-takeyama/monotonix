import type { Job } from '@monotonix/schema';
import { describe, expect, test } from 'vitest';
import {
  decideJob,
  type FailureCap,
  type FailureState,
  type JobDecision,
  type JobStates,
  nextFailureState,
} from './index';
import { buildJob } from './testing';

// Every sequence of events up to a fixed length, driven through decideJob and
// nextFailureState the way the actions drive them, and checked against a
// reference model and against properties that need no model. A failure is
// reported with a shortest sequence that shows it.

// The full event set runs to FULL_LENGTH. The core set runs to CORE_LENGTH,
// the shortest length at which a cap of 3 is held, tried again after the
// cooldown, and held again. One more step multiplies the run time by 5 to 10.
const FULL_LENGTH = 5;
const CORE_LENGTH = 7;
// Measured for the whole file on an Apple M5 Pro: 5.0 s for 8 tests and
// 16 million sequences.
const MEASURED_RUN_TIME_SECONDS = 5;

const COOLDOWN = 2;
const CAPS: (FailureCap | undefined)[] = [
  undefined,
  { maxFailures: 1, cooldownSeconds: COOLDOWN },
  { maxFailures: 2, cooldownSeconds: COOLDOWN },
  { maxFailures: 3, cooldownSeconds: COOLDOWN },
];

type Commit = { ts: number; hash: string };
type Outcome = 'success' | 'failure' | 'lock' | 'cancelled';
type Event =
  // Evaluations of a capped run (the first attempt of a push).
  | 'pushSame' // a push that keeps the app's commit
  | 'pushNew' // a push with a new commit of the app
  | 'pushNewSameTs' // a new commit with the same timestamp and another hash
  | 'evalPrevious' // a run for the previous commit that evaluates late
  // Evaluations of an uncapped run.
  | 'rerunAll' // "Re-run all jobs" of the last run
  // A build without an evaluation.
  | 'rerunFailed' // "Re-run failed jobs" of the last run that built the job
  | 'tick'; // time moves by one unit
// A pull request event changes no state of the branch, so instead of being an
// event it is evaluated at every state of every sequence.

type EventSet = { events: Event[]; outcomes: Outcome[] };

const FULL: EventSet = {
  events: [
    'tick',
    'pushSame',
    'pushNew',
    'pushNewSameTs',
    'evalPrevious',
    'rerunAll',
    'rerunFailed',
  ],
  outcomes: ['success', 'failure', 'lock', 'cancelled'],
};
const CORE: EventSet = {
  events: ['tick', 'pushSame', 'pushNew', 'rerunAll'],
  outcomes: ['success', 'failure', 'lock'],
};

type Build = { commit: Commit; outcome: Outcome; at: number };

type World = {
  now: number;
  head: Commit;
  prev: Commit | undefined;
  commits: number;
  lastRun: Commit | undefined;
  lastBuild: Build | undefined;
  // What DynamoDB holds for the job.
  success: { commitTs: number } | undefined;
  failure: FailureState | undefined;
  // Builds of the head commit that capped runs started and that finished.
  headBuilds: { count: number; firstAt: number };
  // A capped run has tried the job again after holding it.
  retried: boolean;
};

const sameCommit = (a: Commit, b: Commit) => a.ts === b.ts && a.hash === b.hash;

// Written from the Rule section of the design, over the whole history of
// builds. It shares no code with decideJob or nextFailureState.
const reference = (
  history: readonly Build[],
  commit: Commit,
  now: number,
  cap: FailureCap | undefined,
  capped: boolean,
): JobDecision => {
  if (history.some(b => b.outcome === 'success' && b.commit.ts >= commit.ts)) {
    return { kind: 'skip', reason: 'success' };
  }
  if (!cap || !capped) {
    return { kind: 'claim' };
  }
  let failureCount = 0;
  let lastFailedAt = 0;
  for (const b of history) {
    if (b.outcome !== 'failure') {
      continue;
    }
    if (b.commit.ts > commit.ts) {
      // A newer commit's failures are never replaced by this commit's.
      return { kind: 'claim' };
    }
    if (sameCommit(b.commit, commit)) {
      failureCount += 1;
      lastFailedAt = b.at;
    } else if (b.commit.ts === commit.ts) {
      failureCount = 0;
    }
  }
  if (
    failureCount >= cap.maxFailures &&
    now - lastFailedAt < cap.cooldownSeconds
  ) {
    return {
      kind: 'hold',
      failureCount,
      lastFailedAt,
      retryAt: lastFailedAt + cap.cooldownSeconds,
    };
  }
  return { kind: 'claim' };
};

type Counterexample = {
  property: string;
  sequence: string[];
  got: unknown;
  want?: unknown;
};

const explore = (
  cap: FailureCap | undefined,
  { events, outcomes }: EventSet,
  maxLength: number,
): {
  counterexample?: Counterexample;
  sequences: number;
  held: boolean;
  heldAfterRetry: boolean;
} => {
  const jobs = new Map<string, Job>();
  const jobOf = (commit: Commit) => {
    const key = `${commit.ts}#${commit.hash}`;
    let job = jobs.get(key);
    if (!job) {
      job = buildJob({ commitTs: commit.ts, commitHash: commit.hash });
      jobs.set(key, job);
    }
    return job;
  };
  const history: Build[] = [];
  const sequence: string[] = [];
  let sequences = 0;
  let length = 0;
  let held = false;
  let heldAfterRetry = false;

  const statesOf = (world: World): JobStates => ({
    success: world.success,
    failure: world.failure,
  });

  const decide = (
    world: World,
    commit: Commit,
    capped: boolean,
    overrides: { now?: number; cap?: FailureCap; states?: JobStates } = {},
  ) =>
    decideJob({
      job: jobOf(commit),
      states: overrides.states ?? statesOf(world),
      runId: 'run',
      now: overrides.now ?? world.now,
      cap: 'cap' in overrides ? overrides.cap : cap,
      capped,
    });

  // Checks one evaluation and returns what failed, if anything.
  const check = (
    world: World,
    commit: Commit,
    capped: boolean,
    got: JobDecision,
  ): Omit<Counterexample, 'sequence'> | undefined => {
    if (got.kind === 'hold') {
      held = true;
      heldAfterRetry ||= world.retried;
      if (!history.some(b => sameCommit(b.commit, commit))) {
        return { property: 'a new commit is never held', got };
      }
      if (!capped) {
        return { property: 'an uncapped run never holds', got };
      }
      if (cap && world.failure) {
        const due = world.failure.lastFailedAt + cap.cooldownSeconds;
        for (const now of [due, due + cap.cooldownSeconds]) {
          const retried = decide(world, commit, true, { now });
          if (retried.kind !== 'claim') {
            return {
              property:
                'a held job is claimed by a capped run at lastFailedAt + cooldown or later',
              got: { now, decision: retried },
            };
          }
        }
      }
    }
    const uncapped = decide(world, commit, capped, { cap: undefined });
    const withoutFailure = decide(world, commit, capped, {
      cap: undefined,
      states: { ...statesOf(world), failure: undefined },
    });
    if (!equal(uncapped, withoutFailure)) {
      return {
        property: 'without a cap, the failure state changes nothing',
        got: uncapped,
        want: withoutFailure,
      };
    }
    const want = reference(history, commit, world.now, cap, capped);
    if (!equal(got, want)) {
      return { property: 'matches the reference model', got, want };
    }
    return undefined;
  };

  const build = (world: World, commit: Commit, outcome: Outcome): World => {
    const b = { commit, outcome, at: world.now };
    history.push(b);
    let { success, failure, headBuilds } = world;
    if (outcome === 'success' && (!success || success.commitTs < commit.ts)) {
      success = { commitTs: commit.ts };
    }
    if (outcome === 'failure') {
      const next = nextFailureState({
        current: failure,
        job: jobOf(commit),
        now: b.at,
      });
      failure = next ?? failure;
      // A late run's failure of another commit with the head's timestamp
      // replaces the head's count, as the design's recording rule says, so
      // the head's bound starts over.
      if (
        next &&
        commit.ts === world.head.ts &&
        !sameCommit(commit, world.head)
      ) {
        headBuilds = { count: 0, firstAt: 0 };
      }
    }
    return { ...world, success, failure, headBuilds, lastBuild: b };
  };

  const dfs = (world: World, depth: number): Counterexample | undefined => {
    // A pull request event at this state.
    const pr = decide(world, world.head, false);
    const prFailure = check(world, world.head, false, pr);
    if (prFailure) {
      return { ...prFailure, sequence: [...sequence, 'pullRequest'] };
    }
    if (depth === length) {
      sequences += 1;
      return undefined;
    }
    for (const event of events) {
      const found = step(world, event, depth);
      if (found) {
        return found;
      }
    }
    return undefined;
  };

  const runBuilds = (
    world: World,
    commit: Commit,
    depth: number,
    label: string,
    countsForHead: boolean,
  ): Counterexample | undefined => {
    for (const outcome of outcomes) {
      sequence.push(`${label}:${outcome}`);
      const found = afterBuild(
        build(world, commit, outcome),
        depth,
        countsForHead && (outcome === 'success' || outcome === 'failure'),
      );
      history.pop();
      sequence.pop();
      if (found) {
        return found;
      }
    }
    return undefined;
  };

  const afterBuild = (
    world: World,
    depth: number,
    countsForHead: boolean,
  ): Counterexample | undefined => {
    if (!cap || !countsForHead) {
      return dfs(world, depth + 1);
    }
    const { count, firstAt } = world.headBuilds;
    const headBuilds = {
      count: count + 1,
      firstAt: count === 0 ? world.now : firstAt,
    };
    const bound =
      cap.maxFailures +
      1 +
      Math.floor((world.now - headBuilds.firstAt) / cap.cooldownSeconds);
    if (headBuilds.count > bound) {
      return {
        property:
          'capped runs start at most maxFailures + 1 + floor(elapsed / cooldown) builds of one commit',
        sequence: [...sequence],
        got: headBuilds.count,
        want: bound,
      };
    }
    return dfs({ ...world, headBuilds }, depth + 1);
  };

  const step = (
    world: World,
    event: Event,
    depth: number,
  ): Counterexample | undefined => {
    if (event === 'tick') {
      sequence.push('tick');
      const found = dfs({ ...world, now: world.now + 1 }, depth + 1);
      sequence.pop();
      return found;
    }
    if (event === 'rerunFailed') {
      const last = world.lastBuild;
      if (!last || last.outcome === 'success') {
        return undefined;
      }
      return runBuilds(world, last.commit, depth, event, false);
    }

    let next: World;
    let capped = true;
    if (event === 'pushSame') {
      next = { ...world, lastRun: world.head };
    } else if (event === 'pushNew' || event === 'pushNewSameTs') {
      const head = {
        ts: event === 'pushNew' ? world.head.ts + 1 : world.head.ts,
        hash: `c${world.commits + 1}`,
      };
      next = {
        ...world,
        head,
        prev: world.head,
        commits: world.commits + 1,
        lastRun: head,
        headBuilds: { count: 0, firstAt: 0 },
      };
    } else if (event === 'evalPrevious') {
      if (!world.prev) {
        return undefined;
      }
      next = { ...world, lastRun: world.prev };
    } else {
      if (!world.lastRun) {
        return undefined;
      }
      next = world;
      capped = false;
    }
    const commit = next.lastRun;
    if (!commit) {
      return undefined;
    }

    const got = decide(next, commit, capped);
    const failed = check(next, commit, capped, got);
    if (failed) {
      return { ...failed, sequence: [...sequence, event] };
    }
    if (got.kind !== 'claim') {
      sequence.push(`${event}:${got.kind}`);
      const found = dfs(next, depth + 1);
      sequence.pop();
      return found;
    }
    const { failure } = next;
    const retry =
      capped &&
      cap !== undefined &&
      failure !== undefined &&
      sameCommit(commit, { ts: failure.commitTs, hash: failure.commitHash }) &&
      failure.failureCount >= cap.maxFailures;
    return runBuilds(
      retry ? { ...next, retried: true } : next,
      commit,
      depth,
      event,
      capped && sameCommit(commit, next.head),
    );
  };

  const start: World = {
    now: 0,
    head: { ts: 100, hash: 'c0' },
    prev: undefined,
    commits: 0,
    lastRun: undefined,
    lastBuild: undefined,
    success: undefined,
    failure: undefined,
    headBuilds: { count: 0, firstAt: 0 },
    retried: false,
  };
  // Every prefix is checked on the way down, so one pass at the full length
  // checks every shorter sequence too. Only when it fails, search again from
  // length 1 to report a shortest counterexample.
  length = maxLength;
  if (!dfs(start, 0)) {
    return { sequences, held, heldAfterRetry };
  }
  for (length = 1; ; length++) {
    sequences = 0;
    const counterexample = dfs(start, 0);
    if (counterexample) {
      return { counterexample, sequences, held, heldAfterRetry };
    }
  }
};

const equal = (a: JobDecision, b: JobDecision) =>
  a.kind === b.kind &&
  (a.kind !== 'skip' || b.kind !== 'skip' || a.reason === b.reason) &&
  (a.kind !== 'hold' ||
    b.kind !== 'hold' ||
    (a.failureCount === b.failureCount &&
      a.lastFailedAt === b.lastFailedAt &&
      a.retryAt === b.retryAt));

const capName = (cap: FailureCap | undefined) =>
  cap ? `max-failures ${cap.maxFailures}` : 'no cap';

describe('decideJob and nextFailureState over every sequence of events', () => {
  describe.each([
    ['full event set', FULL, FULL_LENGTH],
    ['core event set', CORE, CORE_LENGTH],
  ] as const)('%s', (_, set, length) => {
    test.each(CAPS.map(cap => [capName(cap), cap] as const))(
      `%s, up to length ${length}`,
      (_, cap) => {
        const { counterexample, sequences, held, heldAfterRetry } = explore(
          cap,
          set,
          length,
        );
        expect(counterexample).toBeUndefined();
        expect(sequences).toBeGreaterThan(0);
        // Both lengths reach a hold. The core set also reaches a hold after
        // the job was tried again once the cooldown had passed.
        expect(held).toBe(cap !== undefined);
        if (set === CORE) {
          expect(heldAfterRetry).toBe(cap !== undefined);
        }
      },
      MEASURED_RUN_TIME_SECONDS * 10 * 1000,
    );
  });
});
