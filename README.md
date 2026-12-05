# Monotonix

**Monotonix makes deploy monotonic.**

Monotonix is an extensible, composable set of building blocks for CI/CD pipelines on GitHub Actions. It empowers developers to create streamlined, efficient workflows for building, testing, and deploying applications in multi-app repository with flexibility and ease.

## Key Features

- **Monotonic Deployment**: Only build and deploy changed applications, preventing duplicate work
- **State Tracking**: Uses DynamoDB to track job execution state with automatic cleanup
- **Multi-Environment Support**: Configure different environments (production, staging, PR) with separate AWS accounts and IAM roles
- **Docker Build Integration**: Seamless AWS ECR integration with multi-platform builds
- **Extensible Job Types**: Define custom job types for any workflow (testing, linting, deployment, etc.)
- **Flexible Configuration**: YAML-based configuration with global and per-app settings

## Quick Start

### 1. Repository Setup

Create the following directory structure in your monorepo:

```
your-repo/
├── apps/
│   ├── monotonix-global.yaml
│   ├── app1/
│   │   ├── Dockerfile
│   │   ├── go.mod
│   │   ├── main.go
│   │   └── monotonix.yaml
│   └── app2/
│       ├── Dockerfile
│       ├── go.mod
│       ├── main.go
│       └── monotonix.yaml
└── .github/
    └── workflows/
        └── docker-build.yml
```

### 2. Global Configuration

Create `monotonix-global.yaml` in the `apps/` directory:

```yaml
job_types:
  docker_build:
    registries:
      aws:
        iams:
          prd:
            role: arn:aws:iam::YOUR-PROD-ACCOUNT:role/monotonix-builder
            region: ap-northeast-1
          dev_main:
            role: arn:aws:iam::YOUR-DEV-ACCOUNT:role/monotonix-builder-main
            region: ap-northeast-1
          dev_pr:
            role: arn:aws:iam::YOUR-DEV-ACCOUNT:role/monotonix-builder-pr
            region: ap-northeast-1
        repositories:
          prd:
            type: private
            base_url: YOUR-PROD-ACCOUNT.dkr.ecr.ap-northeast-1.amazonaws.com/your-repo
          dev_main:
            type: private
            base_url: YOUR-DEV-ACCOUNT.dkr.ecr.ap-northeast-1.amazonaws.com/your-repo
          dev_pr:
            type: private
            base_url: YOUR-DEV-ACCOUNT.dkr.ecr.ap-northeast-1.amazonaws.com/your-repo-pr
      gcp:
        iams:
          dev_main:
            workload_identity_provider: projects/YOUR-PROJECT-NUMBER/locations/global/workloadIdentityPools/github/providers/YOUR-PROVIDER
            service_account: monotonix-builder@YOUR-PROJECT.iam.gserviceaccount.com
        repositories:
          dev_main:
            base_url: asia-northeast1-docker.pkg.dev/YOUR-PROJECT/YOUR-REPOSITORY
```

### 3. Application Configuration

Create `monotonix.yaml` in each app directory:

```yaml
app:
  depends_on: [] # Optional: specify dependencies
  # Example with dependencies:
  # depends_on:
  #   - $repoRoot/apps/shared/lib  # $repoRoot/ prefix = from repository root
  #   - ../common                  # Relative path = from app directory

jobs:
  # Production build on main branch
  build_prd:
    on:
      push:
        branches: [main]
    configs:
      docker_build:
        registry:
          type: aws
          aws:
            iam: prd
            repository: prd
        tagging: semver_datetime
        platforms:
          - linux/amd64

  # Development build on main branch
  build_dev_main:
    on:
      push:
        branches: [main]
    configs:
      docker_build:
        registry:
          type: aws
          aws:
            iam: dev_main
            repository: dev_main
        tagging: always_latest
        platforms:
          - linux/amd64

  # PR builds
  build_dev_pr:
    on:
      pull_request:
    configs:
      docker_build:
        registry:
          type: aws
          aws:
            iam: dev_pr
            repository: dev_pr
        tagging: pull_request
        platforms:
          - linux/amd64

  # Go testing (custom job type)
  go_test:
    on:
      pull_request:
      push:
        branches: [main]
    configs:
      go_test:
```

To push to Google Cloud Artifact Registry instead, set the registry `type` to `gcp`:

```yaml
configs:
  docker_build:
    registry:
      type: gcp
      gcp:
        iam: dev_main
        repository: dev_main
    tagging: always_latest
    platforms:
      - linux/amd64
```

### 4. GitHub Actions Workflow

Create `.github/workflows/docker-build.yml`:

```yaml
name: Docker Build

on:
  push:
    branches:
      - main
    paths:
      - .github/workflows/docker-build.yml
      - apps/**
  pull_request:
    paths:
      - .github/workflows/docker-build.yml
      - apps/**

jobs:
  setup:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    outputs:
      jobs: ${{ steps.load-docker-build-job-params.outputs.result }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: yuya-takeyama/monotonix/actions/load-jobs@main
        with:
          root-dir: apps
          required-config-keys: 'docker_build'
      - if: ${{ github.event_name == 'pull_request' }}
        uses: yuya-takeyama/monotonix/actions/filter-jobs-by-changed-files@main
        with:
          root-dir: apps
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::YOUR-ACCOUNT:role/monotonix-state-manager
          aws-region: YOUR-REGION
      - uses: yuya-takeyama/monotonix/actions/filter-jobs-by-dynamodb-state@main
        with:
          dynamodb-table: monotonix-state
          dynamodb-region: YOUR-REGION
      - id: load-docker-build-job-params
        uses: yuya-takeyama/monotonix/actions/load-docker-build-job-params@main
        with:
          global-config-file-path: apps/monotonix-global.yaml
          timezone: Asia/Tokyo # Timezone for semver_datetime tagging

  build:
    name: ${{ matrix.job.context.label }}
    needs: setup
    if: ${{ needs.setup.outputs.jobs != '[]' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
      actions: read
    strategy:
      matrix:
        job: ${{ fromJSON(needs.setup.outputs.jobs) }}
    steps:
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::YOUR-ACCOUNT:role/monotonix-state-manager
          aws-region: YOUR-REGION
      - uses: yuya-takeyama/monotonix/actions/set-dynamodb-state-to-running@main
        with:
          dynamodb-table: monotonix-state
          dynamodb-region: YOUR-REGION
          job: ${{ toJSON(matrix.job) }}
      - uses: actions/checkout@v4

      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ matrix.job.params.docker_build.registry.aws.iam.role }}
          aws-region: ${{ matrix.job.params.docker_build.registry.aws.iam.region }}
      - uses: aws-actions/amazon-ecr-login@v2
        with:
          registry-type: ${{ matrix.job.params.docker_build.registry.aws.repository.type }}
      - uses: docker/setup-buildx-action@v3
      - uses: docker/build-push-action@v6
        with:
          context: ${{ matrix.job.params.docker_build.context }}
          push: true
          tags: ${{ matrix.job.params.docker_build.tags }}
          platforms: ${{ matrix.job.params.docker_build.platforms }}
```

For jobs that push to Google Cloud Artifact Registry, replace the second `aws-actions/configure-aws-credentials` step and the `aws-actions/amazon-ecr-login` step of the `build` job with Workload Identity Federation auth and a Docker login (the first `aws-actions/configure-aws-credentials` step handles DynamoDB state and stays):

```yaml
- id: auth
  uses: google-github-actions/auth@v3
  with:
    workload_identity_provider: ${{ matrix.job.params.docker_build.registry.gcp.iam.workload_identity_provider }}
    service_account: ${{ matrix.job.params.docker_build.registry.gcp.iam.service_account }}
    token_format: access_token
- uses: docker/login-action@v3
  with:
    registry: ${{ matrix.job.params.docker_build.registry.gcp.repository.host }}
    username: oauth2accesstoken
    password: ${{ steps.auth.outputs.access_token }}
- uses: docker/setup-buildx-action@v3
- uses: docker/build-push-action@v6
  with:
    context: ${{ matrix.job.params.docker_build.context }}
    push: true
    tags: ${{ matrix.job.params.docker_build.tags }}
    platforms: ${{ matrix.job.params.docker_build.platforms }}
```

State tracking (`filter-jobs-by-dynamodb-state` / `set-dynamodb-state-to-running`) is DynamoDB-based regardless of registry provider, so the AWS credentials steps for state management remain required even when images are pushed to Google Cloud.

### How state tracking keeps one run per job

Each job has two states in DynamoDB, and each action writes one of them. Both name the workflow run that holds them (`GITHUB_RUN_ID`) and the commit it builds.

- The claimed state decides which run builds a commit. `filter-jobs-by-dynamodb-state` writes it.
- The running state decides the order in which commits build. `set-dynamodb-state-to-running` writes it.

`filter-jobs-by-dynamodb-state` decides which jobs a workflow run builds. It skips a job whose commit is already in success state, and a job that another run is still building for the same or a newer commit. It claims every other job. The claim is a conditional write, so when two runs for the same commit filter the job at the same time, only one of them keeps it. The other run drops the job and logs which run claimed it. A run for a newer commit takes over the claim, and a run for an older commit drops the job.

`set-dynamodb-state-to-running` runs at the start of the build job and takes the running state. It fails, naming the run and commit that hold the running state, when another run holds it for the same commit or for a newer commit. An older commit therefore does not start while a newer commit's running state exists. It does not look at the claim, so an older commit still builds when a newer commit has claimed the job but has not started yet.

The post step of `set-dynamodb-state-to-running` records success when the job succeeded and this run took the running state. It then deletes the running state and the claimed state if this run still holds them, and leaves them if another run holds them. The post step does this even when the main step failed, so a build job that could not start still releases its claim.

A claim stops blocking other runs for the same commit when one of these happens:

- The post step of `set-dynamodb-state-to-running` in the run that holds it deletes it.
- Its TTL passes: `claim-ttl` of `filter-jobs-by-dynamodb-state` for the claim (default `15m`), `running-ttl` of `set-dynamodb-state-to-running` for the running state (default `1h`). An expired state gives way to the same or a newer commit even before DynamoDB TTL deletes it.

To keep claims accurate, set up the workflow this way:

- Run `filter-jobs-by-dynamodb-state` after the other job filters, so every job it keeps reaches a build job.
- Run `set-dynamodb-state-to-running` in every build job that gets its jobs from `filter-jobs-by-dynamodb-state`.
- Use the same version of `filter-jobs-by-dynamodb-state` and `set-dynamodb-state-to-running`.
- Set `running-ttl` of `set-dynamodb-state-to-running` longer than your longest build. While a build is running, `filter-jobs-by-dynamodb-state` skips that job for other runs of the same or an older commit, so the claim only has to last until the build job starts. Once the running state expires, another run for the same commit can take the job and fail in `set-dynamodb-state-to-running`.

If a run is cancelled or fails after `filter-jobs-by-dynamodb-state` and before its build job reaches `set-dynamodb-state-to-running`, for example when `fail-fast` cancels queued matrix jobs, its claim blocks that job for the same commit until `claim-ttl` passes. Keep `claim-ttl` just above the usual wait between the setup job and the start of the build jobs. If a build job waits longer than that, another run for the same commit can claim the job and then fail in `set-dynamodb-state-to-running`. Runs for newer commits are not blocked. A re-run of the same workflow run keeps its claim, because the run ID does not change.

### Holding jobs that keep failing

On a long-lived branch such as `main`, a job that fails runs again on every push until someone fixes it, including pushes that do not touch its app. To stop that, set `max-failures` on `filter-jobs-by-dynamodb-state`:

```yaml
- uses: yuya-takeyama/monotonix/actions/filter-jobs-by-dynamodb-state@main
  with:
    dynamodb-table: YOUR-TABLE
    dynamodb-region: YOUR-REGION
    max-failures: 3
    failure-cooldown: 2h # optional
```

- `max-failures`: a positive integer. When a job has failed this many times on the current commit of its app, runs hold it. Empty (the default) means no cap, and the action behaves as before.
- `failure-cooldown`: how long after its last failure a held job is tried once more (format: `1d`, `2h`, `30m`, `1s`, or a combination). Empty (the default) means `2h`. Setting it without `max-failures` is an error.

Only the first attempt of a run started by `push` or `schedule` holds jobs. Pull requests, manual runs (`workflow_dispatch`), `repository_dispatch` and re-runs always build. A held job is dropped like a job that is already in success state. It gets a notice annotation, and the step summary lists every held job with its commit, its failure count and the time after which it is tried again. A run in which every job is held or skipped has an empty matrix, so it is not red.

The commit of a job is the last commit that touched its app or its `depends_on`. A new commit of the app starts the count from zero, so a fix builds as soon as it is pushed. A commit that does not touch the app, such as a workflow change or a rotated secret, keeps the app's commit, so the job stays held until the cooldown passes.

Once the cooldown has passed, the next push or scheduled run builds the job once. No run is started for it, so if nothing triggers the workflow, the job waits. If that build fails, the job is held for another cooldown.

To build a held job now, use "Re-run all jobs" on the run that held it, or run the workflow manually. "Re-run failed jobs" does not build it, because the setup job that held it succeeded and is not re-run.

The post step of `set-dynamodb-state-to-running` records a failure when the job fails after the main step took the running state. It records before it releases the running and claimed states, whatever the inputs of `filter-jobs-by-dynamodb-state` are, in a failure state that expires with `success-ttl`. It needs no new IAM permission. These do not count as failures:

- The main step failed because another run holds the running state for the same or a newer commit.
- The job was cancelled, by `fail-fast`, a concurrency group or a person.
- The job failed before it reached `set-dynamodb-state-to-running`.
- The runner died, or the post step could not reach DynamoDB.
- The commit of the job is unknown, because `load-jobs` could not read it. Such a job is never held.

A job that hits `timeout-minutes` may not count, because GitHub may report it to the post step as cancelled rather than failed.

Use the same version of `filter-jobs-by-dynamodb-state` and `set-dynamodb-state-to-running`. An older `filter-jobs-by-dynamodb-state` logs a parse warning for each failure state it reads until the state expires, and an older `set-dynamodb-state-to-running` records no failures, so `max-failures` never holds anything.

## AWS Setup

### 1. Create DynamoDB Table

```bash
aws dynamodb create-table \
  --table-name monotonix-state \
  --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST \
  --time-to-live-specification AttributeName=ttl,Enabled=true
```

### 2. Create IAM Roles

Create IAM roles with the following permissions:

#### State Manager Role

For DynamoDB state management operations. `filter-jobs-by-dynamodb-state` uses `dynamodb:Query` and `dynamodb:PutItem`, and `set-dynamodb-state-to-running` uses `dynamodb:PutItem` and `dynamodb:DeleteItem`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["dynamodb:DeleteItem", "dynamodb:PutItem", "dynamodb:Query"],
      "Resource": "arn:aws:dynamodb:*:*:table/monotonix-state"
    }
  ]
}
```

#### Docker Build Roles

For each environment (prd, dev_main, dev_pr):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "ecr:GetAuthorizationToken",
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage"
      ],
      "Resource": "*"
    }
  ]
}
```

### 3. Create ECR Repositories

```bash
# Production repository
aws ecr create-repository --repository-name your-repo/your-app --region ap-northeast-1

# Development repository
aws ecr create-repository --repository-name your-repo/your-app --region ap-northeast-1

# PR repository
aws ecr create-repository --repository-name your-repo-pr/your-app --region ap-northeast-1
```

## Google Cloud Setup

### 1. Create an Artifact Registry Repository

```bash
gcloud artifacts repositories create YOUR-REPOSITORY \
  --repository-format=docker \
  --location=asia-northeast1
```

### 2. Configure Workload Identity Federation

Create a workload identity pool and an OIDC provider for GitHub Actions:

```bash
gcloud iam workload-identity-pools create github \
  --location=global \
  --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc YOUR-PROVIDER \
  --location=global \
  --workload-identity-pool=github \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository == 'YOUR-ORG/YOUR-REPO'"
```

The full provider resource name for `workload_identity_provider` can be obtained with:

```bash
gcloud iam workload-identity-pools providers describe YOUR-PROVIDER \
  --location=global \
  --workload-identity-pool=github \
  --format='value(name)'
```

### 3. Create a Service Account and Grant Permissions

```bash
gcloud iam service-accounts create monotonix-builder

# Allow the service account to push images
gcloud artifacts repositories add-iam-policy-binding YOUR-REPOSITORY \
  --location=asia-northeast1 \
  --member="serviceAccount:monotonix-builder@YOUR-PROJECT.iam.gserviceaccount.com" \
  --role="roles/artifactregistry.writer"

# Allow the GitHub repository to impersonate the service account
gcloud iam service-accounts add-iam-policy-binding \
  monotonix-builder@YOUR-PROJECT.iam.gserviceaccount.com \
  --member="principalSet://iam.googleapis.com/projects/YOUR-PROJECT-NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/YOUR-ORG/YOUR-REPO" \
  --role="roles/iam.workloadIdentityUser"
```

## Extensible Job Types

Monotonix is designed to be extensible beyond Docker builds. You can define any custom job type by:

1. **Adding a config key** in your `monotonix.yaml`:

   ```yaml
   jobs:
     my_custom_job:
       on:
         pull_request:
       configs:
         my_job_type: # Any key you choose
           # Your custom configuration (can be empty)
   ```

2. **Creating a separate GitHub Actions workflow** that targets that job type:

   ```yaml
   name: My Custom Workflow

   on:
     push:
       branches:
         - main
        paths:
          - .github/workflows/my-custom.yml
          - apps/**
     pull_request:
       paths:
         - .github/workflows/my-custom.yml
         - apps/**

   jobs:
     setup:
       runs-on: ubuntu-latest
       outputs:
         jobs: ${{ steps.filter-jobs-by-dynamodb-state.outputs.result }}
       steps:
         - uses: actions/checkout@v4
           with:
             fetch-depth: 0
         - uses: yuya-takeyama/monotonix/actions/load-jobs@main
           with:
             root-dir: apps
             required-config-keys: 'my_job_type' # Filter for your job type
         - if: ${{ github.event_name == 'pull_request' }}
           uses: yuya-takeyama/monotonix/actions/filter-jobs-by-changed-files@main
           with:
             root-dir: apps
         # ... state management steps (AWS credentials, DynamoDB filtering)
         - id: filter-jobs-by-dynamodb-state
           uses: yuya-takeyama/monotonix/actions/filter-jobs-by-dynamodb-state@main
           with:
             dynamodb-table: monotonix-state
             dynamodb-region: YOUR-REGION

     execute:
       needs: setup
       if: ${{ needs.setup.outputs.jobs != '[]' }}
       strategy:
         matrix:
           job: ${{ fromJSON(needs.setup.outputs.jobs) }}
       steps:
         # ... AWS credentials step for state management
         - uses: yuya-takeyama/monotonix/actions/set-dynamodb-state-to-running@main
           with:
             dynamodb-table: monotonix-state
             dynamodb-region: YOUR-REGION
             job: ${{ toJSON(matrix.job) }}
         # ... your custom execution steps
   ```

### Examples of Custom Job Types

- **Go Testing**: `go_test` with separate go-test.yml workflow
- **Linting**: `lint` with lint.yml workflow for ESLint, Prettier, etc.
- **Security Scanning**: `security_scan` with security.yml workflow
- **Database Migrations**: `migrate` with migrate.yml workflow
- **Terraform**: `terraform` with terraform.yml workflow

Each job type gets its own workflow file, allowing for:

- Independent triggering and execution
- Job-specific configuration and steps
- Parallel execution of different job types
- Clear separation of concerns

The Monotonix actions automatically handle:

- Job filtering by changed files
- State tracking in DynamoDB
- Deduplication across environments

## Jobs I/O Between Actions

Monotonix passes jobs between actions through a temporary file by default. Each
jobs-producing action writes the JSON payload to `result-file`, exports only the
file path as `MONOTONIX_JOBS_FILE`, and keeps the `result` output for GitHub
Actions dynamic matrices.

Use the final setup step output for workflow matrices:

```yaml
outputs:
  jobs: ${{ steps.load-docker-build-job-params.outputs.result }}
```

For custom chaining, prefer `jobs-file`:

```yaml
- id: load-jobs
  uses: yuya-takeyama/monotonix/actions/load-jobs@main
  with:
    root-dir: apps
    required-config-keys: 'my_job_type'

- uses: yuya-takeyama/monotonix/actions/filter-jobs-by-changed-files@main
  with:
    jobs-file: ${{ steps.load-jobs.outputs.result-file }}
```

`MONOTONIX_JOBS` is kept only as a legacy compatibility path for small payloads
and should not be used for setup job outputs.

## Configuration Reference

### Tagging Strategies

- `semver_datetime`: Semantic version with datetime (e.g., `v1.0.0-20240101120000`)
- `always_latest`: Always tag as `latest`
- `pull_request`: Tag with PR number (e.g., `pr-123`)

### Docker Platforms

- `linux/amd64`: AMD64 architecture
- `linux/arm64`: ARM64 architecture

### Event Triggers

- `push.branches`: Trigger on push to specific branches
- `pull_request`: Trigger on pull request events
- `pull_request_target`: Trigger on pull request target events (for building from forks)

## Examples

See the [monotonix-playground](https://github.com/yuya-takeyama/monotonix-playground) repository for complete working examples.

## Development

For development setup and contribution guidelines, see [CLAUDE.md](CLAUDE.md).
