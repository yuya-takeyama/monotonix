# Design: Hold Jobs That Keep Failing

Date: 2026-12-05
Status: Draft

## Overview

On a long-lived branch such as `main`, every push re-evaluates every job, and
`filter-jobs-by-dynamodb-state` keeps any job whose commit has no success
state. A job that fails on the same commit therefore runs again on every push
to the repository, including pushes that do not touch its app, until someone
fixes it. A broken app turns unrelated runs red and spends runner time on a
build that is known to fail.

This design adds an opt-in cap. When a job has failed a set number of times on
the same commit of its app, `filter-jobs-by-dynamodb-state` holds it in runs
started by a push or a schedule, and lets it try once at the first such run
after a cooldown has passed since its last failure. A new commit of the app,
a pull request, a manual run and a re-run of all jobs always run. Without the
new input, behaviour is unchanged.

## Goals

- Stop a job that keeps failing on the same commit from running on every push.
- Keep the default behaviour exactly as it is today.
- Run a fix to the app as soon as it is pushed: a new commit of the app starts
  its count from zero.
- Keep trying a held job, so a transient failure (a registry outage, a flaky
  install) clears without a push to the app.
- Never hold a job where hiding it could let a broken change through or would
  surprise the person who started the run: pull requests, manual runs and
  re-runs.
- Need no new IAM permission.

## Non-Goals

- Retrying a failed job automatically within a run. Monotonix only decides
  whether the next run builds the job.
- Capping across commits. Every new commit gets its own count.
- Treating the build order lock (`set-dynamodb-state-to-running` refusing an
  older commit) as a failure. That is a separate problem.
- Starting a run when the cooldown passes. A held job is tried at the first
  evaluation after the cooldown, which happens only when a workflow run starts.
- Noticing fixes outside the app. A commit that does not touch the app or its
  `depends_on` (a workflow change, a rotated secret, a new base image) keeps
  the app's commit, so the job stays held until the cooldown passes, exactly
  as a succeeded job is not rebuilt by such a commit today. Run the workflow
  manually or re-run all jobs to build it at once.

## Configuration Interface

Two inputs are added to `filter-jobs-by-dynamodb-state`. Nothing changes in
`set-dynamodb-state-to-running`'s inputs.

```yaml
- uses: yuya-takeyama/monotonix/actions/filter-jobs-by-dynamodb-state@vX
  with:
    dynamodb-table: YOUR-TABLE
    dynamodb-region: YOUR-REGION
    max-failures: 3 # optional; no cap when empty (default)
    failure-cooldown: 2h # optional; 2h when empty and max-failures is set
```

- `max-failures`: a positive integer. When a job has failed this many times on
  the current commit of its app, it is held. Empty (the default) means no cap,
  and the action behaves as before.
- `failure-cooldown`: a duration in the existing format (`1d`, `2h`, `30m`,
  `1s`, or a combination). A held job runs once when this much time has passed
  since its last failure. Empty (the default) means `2h` when `max-failures` is
  set.
- Setting `failure-cooldown` without `max-failures` is an error. A setting that
  silently does nothing would make people believe a cap is on.
- `max-failures` that is not a positive integer (`0`, `-1`, `1.5`, `abc`) is an
  error whose message says to leave the input empty for no cap. A
  `failure-cooldown` that `parseDuration` rejects, or that is zero, is an
  error.

The action reads the inputs once and passes a parsed policy into `run`:

```ts
type FailureCap = { maxFailures: number; cooldownSeconds: number };
// undefined means no cap
```

## Definitions

- **Commit of a job**: `job.context.last_commit`, the last commit that touched
  the app (or its `depends_on`). Pushes that do not touch the app keep the same
  commit. Two commits are the same when both `timestamp` and `hash` are equal.
- **Unknown commit**: `last_commit.timestamp` is `0`. `load-jobs` falls back to
  this when it cannot read the commit. A job with an unknown commit is never
  held and its failures are never recorded, because every unknown commit would
  share one count.
- **Failure**: the build job finished with `job.status == failure` after
  `set-dynamodb-state-to-running` took the running state. These do not count:
  - the main step of `set-dynamodb-state-to-running` failed (the build order
    lock refused the run), because the build did not happen;
  - the job was `cancelled` (by `fail-fast`, a concurrency group, or a person);
  - the job failed before reaching `set-dynamodb-state-to-running`;
  - the runner died, or the post step could not reach DynamoDB.
    A job that hits `timeout-minutes` counts only if GitHub gives the post step
    `failure` rather than `cancelled`. This has not been verified, so the README
    says that a timed-out job may not count.
- **Failure count**: the number of failures recorded for the job's current
  commit, from any run, including manual re-runs of failed jobs. A success of
  that commit writes the success state, after which the job is skipped for
  that commit, so the count never needs to be reset on success.
- **Last failure time**: when the post step of the failing build recorded the
  failure (epoch seconds).
- **Capped run**: a workflow run whose `GITHUB_EVENT_NAME` is `push` or
  `schedule` and whose `GITHUB_RUN_ATTEMPT` is `1`. Only capped runs hold
  jobs. Pull request events, `workflow_dispatch`, `repository_dispatch` and
  every re-run (attempt 2 or more) never hold.

## Rule

`filter-jobs-by-dynamodb-state` decides each job in this order. Only step 3 is
new.

1. Skip it when its commit is already in success state (unchanged).
2. Skip it when another run is still building the same or a newer commit
   (unchanged).
3. With a cap, hold it when all of these are true:
   - this is a capped run;
   - the job's commit is not unknown;
   - the failure state is for the job's commit (same timestamp and hash);
   - its failure count is at least `maxFailures`;
   - fewer than `cooldownSeconds` have passed since its last failure
     (`now - lastFailedAt < cooldownSeconds`).
4. Otherwise claim it (unchanged).

A held job is dropped from the result like a skipped job, and is not claimed.
The action reports held jobs in two places:

- a `notice` annotation per held job, naming the commit, the failure count and
  the time after which it will be tried again;
- a table in the step summary listing every held job with the same fields,
  because GitHub shows at most 10 annotations of one kind per step.

Both say that "Re-run all jobs" or a manual run builds the job now. ("Re-run
failed jobs" does not, because the setup job that runs the filter succeeded and
is not re-run.)

A run in which every job is held or skipped has an empty matrix, so it is not
red. This is intended on a long-lived branch, where the failure is already
known. It is why pull requests never hold: a held job would turn a pull request
with a broken app green.

After the cooldown, the next capped run runs the job once. No run is started
for it; if nothing triggers the workflow, the job waits. If that run fails, the
count goes up and the last failure time moves, so the job is held for another
cooldown. Holding a job never changes its failure state, so a held job is tried
at the first capped run that comes at least one cooldown after its last
failure.

"Once per cooldown" relies on the existing claim: two runs that evaluate the
same commit after the cooldown cannot both claim it, and the post step records
the failure before it releases the claim, so a run that evaluates after the
first try has finished sees the new failure. A "Re-run failed jobs" builds
without an evaluation; its failure counts, and only moves the cooldown later.

## State

A third kind of item joins the claimed, running and success states:

| Attribute                | Value                                                                         |
| ------------------------ | ----------------------------------------------------------------------------- |
| `pk`                     | `STATE#${dedupe_key}`                                                         |
| `sk`                     | `${app_path}#${job_key}#failure`                                              |
| `jobStatus`              | `failure`                                                                     |
| `appPath`, `jobKey`      | as in the other states                                                        |
| `commitTs`, `commitHash` | the commit whose failures are counted                                         |
| `failureCount`           | positive integer                                                              |
| `lastFailedAt`           | epoch seconds                                                                 |
| `ttl`                    | the same value the post step uses for the success state (`now + success-ttl`) |

`StateItemSchema` becomes a union keyed on `jobStatus`, so a failure item
carries `failureCount` and `lastFailedAt` and the other kinds do not. Items
whose `jobStatus` the action does not know are ignored without a warning, so a
later kind of item does not flood older versions with annotations.

The filter's `Query` follows `LastEvaluatedKey` until the last page. Today it
reads only the first page (up to 1 MB), and a fourth item per job makes a large
repository reach that limit sooner.

### Recording a failure

The post step of `set-dynamodb-state-to-running` records a failure when the main
step took the running state, the job status is `failure` and the commit is not
unknown. It does so before it releases the running and claimed states. It
always records, whatever the filter's inputs are, because the post step does
not know them; an unused failure item costs one write per failure and expires
with the TTL.

Recording uses only `PutItem`, which the action already needs. Each write asks
for the old item on a failed condition
(`ReturnValuesOnConditionCheckFailure: ALL_OLD`).

1. Put `failureCount = 1` for the job's commit with the condition
   `attribute_not_exists(commitTs) OR commitTs < :commitTs OR (commitTs =
:commitTs AND commitHash <> :commitHash)`.
2. If the condition failed, look at the returned item:
   - no item (it was deleted between attempts): go back to step 1;
   - a newer commit (`commitTs` greater): stop. A failure of an older commit
     must not replace the newer commit's count;
   - the same commit with count `n`: go to step 3.
3. Put `failureCount = n + 1` with the condition `commitTs = :commitTs AND
commitHash = :commitHash AND failureCount = :n`. If the condition failed, go
   back to step 2 with the returned item.
4. Give up after 5 attempts with a warning. Losing a count only delays the
   hold by one failure.

`nextFailureState` (below) is the pure part of steps 1 to 3: given the item
read back (or none), it returns the item to write, or nothing.

Two builds can fail at the same time only for different commits (the running
state lets a newer commit take over), or for the same commit when a person
re-runs failed jobs while another run builds it, so contention is rare; the
loop exists so that it is still correct.

A failure of the recording does not stop the post step from releasing the
running and claimed states.

### Compatibility

- Without `max-failures`, the filter decides exactly as before; failure items
  are written but never read for a decision.
- An older `filter-jobs-by-dynamodb-state` logs a parse warning for each
  failure item it reads, on every run, until the item expires. An older
  `set-dynamodb-state-to-running` records no failures, so a new filter with
  `max-failures` never holds anything. Use the same version of both actions, as
  the README already requires; the CHANGELOG entry says so for this release.

## Code Structure

The decision becomes a pure function in `@monotonix/dynamodb-common`, so it can
be tested without DynamoDB:

```ts
type JobDecision =
  | { kind: 'skip'; reason: 'success' | 'running'; holder?: RunningState }
  | { kind: 'hold'; failureCount: number; lastFailedAt: number; retryAt: number }
  | { kind: 'claim' };

decideJob(input: {
  job: Job;
  states: JobStates; // parsed items for this job: success?, running?, failure?
  runId: string;
  now: number;
  cap: FailureCap | undefined;
  capped: boolean; // a capped run, from GITHUB_EVENT_NAME and GITHUB_RUN_ATTEMPT
}): JobDecision;

nextFailureState(input: {
  current: FailureState | undefined; // as returned by DynamoDB
  job: Job;
  now: number;
}): FailureState | undefined; // undefined: leave the current item alone
```

`run` in `filter-jobs-by-dynamodb-state` queries the items (all pages), groups
them per job, calls `decideJob`, logs skips and holds, writes the summary, and
claims the `claim` decisions as today. The post step's recording loop calls
`nextFailureState` for each attempt.

## Verification

### Exhaustive sequences against a reference model

The decision depends only on comparisons (count against the cap, commit
identity, elapsed time against the cooldown), so a bounded exhaustive check
covers it better than sampled inputs and needs no new dependency.

A vitest test enumerates every sequence of events up to a fixed length, and
drives `decideJob` and `nextFailureState` the way the actions do: an
evaluation that claims runs the build, success writes the success state, a
failure goes through `nextFailureState`, a lock refusal and a cancellation
write nothing. Sequences are enumerated shortest first, so the first
counterexample is a shortest one.

Events:

- Evaluations of a capped run: a push that keeps the app's commit, a push with
  a new commit, a push with a new commit that has the same timestamp and a
  different hash, an evaluation of the previous commit (a run that started
  late).
- Evaluations of an uncapped run: a re-run of all jobs, a pull request event.
- A build without an evaluation: "Re-run failed jobs" of the last run that
  built the job.
- Outcomes of a build: success, failure, refused by the build order lock,
  cancelled.
- Time: advance by one unit; the cooldown is two units, so sequences reach
  "just before", "exactly at" and "after" the cooldown.
- Caps: none, 1, 2 and 3.

The full event set is enumerated to a shorter length, and a core set (pushes
that keep or change the commit, a re-run of all jobs, success, failure, lock
refusal, time) to a longer one, so that a cap of 3 reaches its second hold.
Both lengths are chosen so that the whole test runs in about 10 seconds or less
in CI, and are written in the test.

Properties checked at every evaluation:

- `decideJob` equals a reference model written from the Rule section. The
  model imports nothing from the code under test and recomputes the answer
  from the whole history of builds, not from a stored item.
- With no cap, `decideJob` returns the same decision as with the failure state
  removed, so the cap cannot change today's behaviour.

Properties that do not depend on the reference model, checked on every
sequence:

- A new commit is never held.
- An uncapped run never holds.
- A job held at time `t` is claimed by a capped run at `lastFailedAt +
cooldown` or later, if nothing else skips it.
- On one commit, capped runs start at most `maxFailures + 1 + floor(elapsed /
cooldown)` builds, counted from the last time a failure of another commit
  with the same timestamp replaced the count. Two commits made in the same
  second cannot be ordered, so a late failure of the older one starts the
  count over; this costs extra builds and never holds a job for good.

A prototype of this harness (length 7 over a smaller event set, 44 million
sequences, about 2 seconds) caught each of these deliberate bugs with a
sequence of at most 5 events: an off-by-one in the count, a strict cooldown
boundary, a hold that refreshes the cooldown, counting lock refusals, not
starting over on a new commit, and holding a re-run. The implementation records
in its pull request which mutations it was checked against.

### DynamoDB Local integration tests

The existing integration tests (`MONOTONIX_DYNAMODB_ENDPOINT`) gain cases for
what the enumeration cannot see:

- Recording: the first failure creates count 1; a second on the same commit
  makes 2; a newer commit starts at 1; a commit with the same timestamp and a
  different hash starts at 1; an older commit after a newer one leaves the
  item unchanged.
- A deterministic race: a document client wrapper that writes a competing
  failure item between the recorder's attempts (same commit, then newer
  commit, then a deleted item), checking the final count and that a newer
  commit's item is never replaced.
- The post step records the failure only when the main step took the running
  state, the status is `failure` and the commit is known, records before it
  releases, and still releases the running and claimed states when recording
  throws.
- `run` drops and does not claim a held job, claims it after the cooldown,
  claims it in an uncapped run, claims it when the cap is not set, and reads
  items past the first query page.

### Input parsing

Unit tests for the inputs: empty both (no cap), `max-failures` only (2h),
both, `failure-cooldown` only (error), and invalid values (errors). Unit tests
for deciding a capped run from `GITHUB_EVENT_NAME` and `GITHUB_RUN_ATTEMPT`.

## Documentation

- README: a section on holding jobs that keep failing, next to "How state
  tracking keeps one run per job": the inputs, which runs hold, how to build a
  held job now, what does not count as a failure, and the mixed-version note.
- CHANGELOG: an `Added` entry under Unreleased, and a `Fixed` entry for query
  pagination.
