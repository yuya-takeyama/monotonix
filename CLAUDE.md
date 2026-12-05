# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Monotonix is a composable set of GitHub Actions for building efficient CI/CD pipelines in monorepos. The core concept is "monotonic deployment" - ensuring that only changed applications are built and deployed, with state tracking to prevent duplicate work.

## Architecture

### Monorepo Structure

- **actions/**: GitHub Actions as pnpm workspaces (TypeScript)
- **packages/**: Shared packages (e.g., `@monotonix/utils`, `@monotonix/schema`)
- Uses Turbo for build orchestration across workspaces

### Core Action Pipeline

The actions work together in a specific sequence:

1. `load-jobs`: Scans for `monotonix.yaml` files and loads job configurations
2. `filter-jobs-by-changed-files`: Filters jobs based on changed files in commit/PR
3. `filter-jobs-by-dynamodb-state`: Skips completed jobs and claims the rest for this workflow run in DynamoDB, dropping jobs another run already claimed
4. `load-docker-build-job-params`: Enriches Docker jobs with registry configs from global config
5. `set-dynamodb-state-to-running`: Marks the job as running at the start of the build job, failing when the same or a newer commit is already running, and handles post-completion state updates

### Key Concepts

- **Job**: A unit of work (build, test, deploy) defined in `monotonix.yaml`
- **Dedupe Key**: Unique identifier for job instances (PR number for PRs, git ref for pushes)
- **State Tracking**: DynamoDB stores job execution state with TTL for cleanup
- **Global Config**: Shared configuration for registries, IAM roles, etc. in `monotonix-global.yaml`

## Development Commands

**Important**: Always run build and test commands from the root directory to ensure all dependencies are properly built and tested. Turbo handles caching and parallel execution efficiently, so full builds are fast.

### Building

```bash
pnpm run build          # Build all actions using Turbo
```

### Testing

```bash
pnpm run test           # Run tests for all actions (automatically runs build first)
```

**Note**: Running `pnpm run test` automatically executes `pnpm run build` first due to Turbo's task dependency configuration in `turbo.json`.

### Development Workflow

1. Make your changes to any action or package
2. Run `pnpm run build` from the root directory
3. Run `pnpm run test` from the root directory
4. Commit your changes including the built `dist/` files

Do not filter or skip any packages during build/test - the full suite ensures everything works together correctly.

## Configuration Files

### App Configuration (`monotonix.yaml`)

Defines jobs for a specific application:

```yaml
app:
  depends_on: [] # Optional: specify dependencies
  # Example with dependencies:
  # depends_on:
  #   - $repoRoot/apps/shared/lib  # $repoRoot/ prefix = from repository root
  #   - ../common                  # Relative path = from app directory
jobs:
  job_name:
    on: # GitHub event triggers
      push:
        branches: [main]
    configs: # Job-specific configuration
      docker_build:
        registry: { ... }
        tagging: semver_datetime
        context: ../.. # Optional: relative to app directory
        dockerfile: Dockerfile # Optional: relative to app directory
        # Or use $repoRoot/ prefix for repository root paths:
        # context: $repoRoot/apps/mono
        # dockerfile: $repoRoot/apps/mono/apps/web/Dockerfile
```

### Path Resolution

All path fields (`depends_on`, `context`, `dockerfile`) use the following resolution rules:

- **`$repoRoot/` prefix**: Resolved from repository root (e.g., `$repoRoot/apps/shared` → `apps/shared`)
- **Relative paths**: Resolved from the app directory where `monotonix.yaml` is located (e.g., `../..`, `./Dockerfile`)

### Global Configuration (`monotonix-global.yaml`)

Shared configuration for job types:

```yaml
job_types:
  docker_build:
    registries:
      aws:
        iams: # IAM role mappings
        repositories: # ECR repository configs
```

## Action Implementation Patterns

### TypeScript Structure

Each action follows this pattern:

- `src/index.ts`: GitHub Actions entry point
- `src/run.ts`: Main logic implementation
- `src/schema.ts`: Zod schemas for validation (where applicable)
- `dist/`: Compiled JavaScript (committed to repo)

### Testing

- Uses Vitest
- Test files: `*.test.ts`
- Focus on unit testing core logic in `run.ts`

### Key Dependencies

- `@actions/core`: GitHub Actions SDK
- `@actions/github`: GitHub API client
- `zod`: Schema validation
- `aws-sdk`: DynamoDB operations

## State Management (DynamoDB)

### Schema

- Partition Key: `STATE#{dedupe_key}` (e.g., `STATE#pr/123`, `STATE#refs/heads/main`)
- Sort Key: `{app_path}#{job_key}#{status}` (e.g., `apps/echo#build_prd#running`)
- TTL: Automatic cleanup of old states

### State Values

- `claimed`: Written by `filter-jobs-by-dynamodb-state` for each job it keeps. Decides which workflow run builds a commit
- `running`: Written by `set-dynamodb-state-to-running` when the build job starts. Decides the order in which commits build
- `success`: Job completed successfully
- `failure`: Written by the post step of `set-dynamodb-state-to-running` when the job fails after taking the running state. Counts the failures of one commit (`failureCount`, `lastFailedAt`). `filter-jobs-by-dynamodb-state` holds the job with it when `max-failures` is set (`decideJob` in `@monotonix/dynamodb-common`)
- Records include the commit SHA and timestamp for version comparison. `claimed` and `running` records also include the `runId` (`GITHUB_RUN_ID`) that holds them
- `claimed` and `running` are written with the same conditional put (`acquireState` in `@monotonix/dynamodb-common`), and the post step of `set-dynamodb-state-to-running` deletes both when its own run holds them (`releaseState`)

### Integration Tests

Tests that need DynamoDB run only when `MONOTONIX_DYNAMODB_ENDPOINT` is set, and are skipped otherwise. To run them locally:

```bash
docker run -d --rm -p 8000:8000 amazon/dynamodb-local
MONOTONIX_DYNAMODB_ENDPOINT=http://localhost:8000 pnpm run test
```
