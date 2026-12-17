# AI Harness architecture

## Overview

```
Browser (Next.js app, :4318)
  │  REST (TanStack Query)          WebSocket /ws (LiveClient)
  ▼                                   ▲
AI Harness daemon (Fastify, :4317) ───┘
  ├─ http/security   loopback-Host + Origin guard, CORS
  ├─ routes/*        thin handlers that validate input and call services
  ├─ services/*      domain logic (settings, projects, … one per module)
  ├─ events/bus      typed in-process EventBus with a replay ring buffer
  ├─ ws/gateway      topic subscriptions, replay, backpressure, heartbeats
  └─ db/             Drizzle schema + SQL migrations on SQLite (WAL, FK on)
```

Every state change goes through a service. The service writes to SQLite and then emits a typed event on the bus. The gateway forwards each event to the browsers that are subscribed to one of its topics. The browser never polls; it updates its TanStack Query cache from these events.

## Shared contracts (`packages/shared`)

These are the single source of truth for every type that crosses the process boundary:

- **`enums.ts`**: task statuses, agent roles, engine ids, auth statuses, error kinds, and other enums.
- **`task-state.ts`**: the task state machine (`canTransition`, `assertTransition`, `statusProgress`).
  - Pipeline: `DRAFT → APPROVED → QUEUED → IN_DEVELOPMENT → IN_REVIEW → IN_TESTING → DOCUMENTING → DONE`, with a `FIXING` loop from review or testing.
  - Any queued or active task may pause (`PAUSED_QUOTA`, `PAUSED_AUTH`, `PAUSED_MANUAL`), fail, escalate to `NEEDS_HUMAN`, or be cancelled.
  - A paused task can resume only to the step it paused from (`resumeToStatus`).
- **`settings.ts`**: the `AppSettings` Zod schema, its defaults, and `deepMerge` for partial updates.
- **`events.ts`**: the `EventPayloads` map (event type → Zod payload schema), plus topic helpers.
- **`ws.ts`**: the WebSocket client and server message protocol.

The package ships as TypeScript source. `tsx` and Vitest consume it directly, Next.js consumes it through `transpilePackages`, and tsup bundles it into the daemon build.

## Events and the WebSocket protocol

Every event carries the same fields:

```
{ seq, epoch, type, topics[], ts, payload }
```

- `seq` is monotonic within one daemon process.
- `epoch` changes each time the daemon restarts.
- Topics are `global`, `project:<id>`, `task:<id>`, `run:<id>` and `terminal:<id>`.

| Client → server                         | Server → client                                         |
| --------------------------------------- | ------------------------------------------------------- |
| `subscribe {topics, sinceSeq?, epoch?}` | `hello {connectionId, epoch, seq, version}`             |
| `unsubscribe {topics}`                  | `subscribed {topics, replayed, replayTruncated}`        |
| `ping {t}`                              | `event {event}` · `pong` · `lagged {dropped}` · `error` |

**Reconnecting.** On reconnect the client re-subscribes with its last `seq` and `epoch`. The daemon replays the missed events from a 2,000-event ring buffer. Three conditions mean replay can't be trusted: the buffer was truncated, the epoch changed, or a `lagged` notice arrived. In any of those cases the client invalidates all its queries and refetches.

**Backpressure.** When a socket's send buffer goes over 4 MB, the daemon drops events for that client rather than buffering without bound. It sends a single `lagged` notice once the buffer drains.

**Heartbeats.** The daemon pings every 30 s and terminates clients that don't answer.

## Data model

`apps/daemon/src/db/schema.ts` defines every table in the spec's data model: projects, project_settings, requirements, plans, tasks (with task_status_history), task_dependencies, subtasks, agent_runs, run_events, reviews, review_comments, test_results, errors, checkpoints, engines, engine_sessions, usage_records, mcp_servers, pms_connections, pms_mappings, memory_entries, documents, terminal_sessions and settings.

Conventions:

- Ids are time-sortable strings with a prefix (`prj_…`, `tsk_…`).
- Timestamps are epoch milliseconds.
- JSON columns are typed with `$type<>()`.
- Foreign keys cascade from the project down.

Migrations live in `apps/daemon/drizzle/` and run at startup.

## Projects (Phase 2)

- **`services/fs.ts`.** A directory browser built on the daemon, because a browser can't read local paths itself. It also runs the project path safety checks (`check(path, mode)`).
- **`services/git.ts`.** Helpers built on `simple-git`:
  - `initRepo` creates the repository and makes an initial commit, so later phases can branch into worktrees.
  - `ensureSafeGitignore` adds secret-file patterns to `.gitignore`. As a second safety net, any secret-looking file that still gets staged is removed before the commit.
- **`services/github.ts`.** Uses Octokit to:
  - connect with a personal access token, or import the token from an installed `gh` CLI
  - list repositories and owners
  - create repositories
  - clone, passing the token as an `http.extraheader` through `GIT_CONFIG_*` environment variables
- **`services/secrets.ts`.** Encrypts values with AES-256-GCM, using the secret's name as associated data. The key lives in `AI_HARNESS_HOME/secret.key` with mode 0600.
- **`services/onboarding/analyzer.ts`.** A deterministic analysis with no LLM involved, which produces the `OnboardingReport`.
  - `ProjectService.runOnboarding` runs it in the background and emits `project.onboarding` and `project.updated` events.
  - It fills in only commands the user hasn't set.
  - It replaces the project memory entries that came from earlier onboarding runs.
  - Analyses interrupted by a daemon restart resume on boot.
  - Shutdown waits for any analysis still running before closing the database.

## Engines (Phase 3)

```
EngineRegistry ── AgentEngineAdapter (interface from the spec)
   │                 └─ CliAdapter (shared run loop)
   │                      ├─ ClaudeCodeAdapter   ├─ CodexAdapter
   │                      ├─ GeminiCliAdapter    ├─ AntigravityAdapter
   │                      └─ CustomCliAdapter (UI-configured template + parser)
   ├─ health loop (settings.health.engineCheckIntervalSec) → engine.updated / engine.status_changed
   ├─ per-engine FIFO concurrency gate (settings.concurrency.maxRunsPerEngine)
   └─ TerminalService (node-pty) for login flows
```

- **`engines/types.ts`:** the `AgentEngineAdapter` contract from the spec:
  - `detectInstalled`, `getAuthStatus`, `startLogin`, `logout`
  - `run(input, onEvent)`, `parseUsage`, `classifyError`
- **`engines/cli-adapter.ts`:** the run loop shared by every CLI adapter.
  - Spawns without a shell, using `execa`, and parses stdout line by line into normalised `AgentEvent`s: `session`, `text`, `thinking`, `tool_call`, `tool_result`, `usage`, `rate_limit`, `error` and `log`.
  - Keeps a tail of stderr and supports cancellation (`AbortSignal`) and timeouts.
  - Turns the outcome into an `AgentRunResult`, with a classified `EngineError` when the run fails.
- **`engines/errors.ts`:** classifies failures as `AUTH_EXPIRED`, `QUOTA_EXPIRED`, `RATE_LIMIT`, `NETWORK`, `TOOL_ERROR` or `UNKNOWN`. `parseResetAt` extracts reset times from text: epoch suffixes, ISO timestamps, relative durations ("in 2h 5m") and clock times ("resets 3pm").
- **Run outcomes update engine status.** A quota or rate-limit failure marks the engine `QUOTA_EXHAUSTED` with `resetAt`, and auth probes don't clear that state until `resetAt` has passed. An auth failure marks it `EXPIRED`. Every status change is also written to `engine_sessions`. Phase 6 builds automatic pause and resume on top of this.
- **Status for the UI:** each engine's latest state is kept in the `engines` row (status, account, models, usage windows). `toInfo` adds the adapter's static metadata to make `EngineInfo`.
- **`services/terminals.ts`:** node-pty sessions.
  - Output is batched every 16 ms and sent as _transient_ `terminal.output` bus events, which skip the replay buffer.
  - Each session keeps 256 KB of scrollback, which late viewers load from `GET /api/terminals/:id`.
  - Input and resize arrive over REST.
  - Terminals are killed on daemon shutdown.
- **Fixtures** live in `apps/daemon/test/fixtures/engines`:
  - Claude Code and Antigravity streams were recorded from real runs and sanitized.
  - Codex and Gemini streams were built from their published event contracts, because those CLIs aren't installed on the development machine.
  - Tests drive real subprocesses through a fake CLI (`test/fake-cli.ts`) that replays a fixture and records argv, stdin, cwd and env.

## Requirement chat and Planner (Phase 4)

- **`services/planner/service.ts`, `PlannerService`:**
  - Stores chat messages in `requirements`: kind `message`, `questions`, `plan` or `error`, and status `running`, `done`, `failed` or `cancelled`.
  - Editing a message creates a new version linked through `supersedesId`.
  - Allows at most one planner run per project, with cancellation.
  - Resolves the planner engine from the project's role engines, falling back to the global default.
  - Extracts `@file` and `#TASK-KEY` references, checking them against `git ls-files` and the existing task keys.
  - Plans the wizard's requirement automatically when onboarding reports done or failed.
- **`services/planner/prompt.ts`:** builds the prompt from the project, the onboarding summary, project memory (pinned first, within `memory.maxPromptChars`), the current plan and tasks, the last 12 messages, references and attachments, the engines it may suggest, the planning rules and a strict JSON output contract per mode:
  - `generate_plan`: plan or questions
  - `add_to_plan`: tasks or questions
  - `discuss`: reply
  - `regenerate_plan`: plan
  - `regenerate_task`: task
- **`services/planner/parse.ts`:**
  - Pulls the JSON out of the reply (prefers the last fenced block, otherwise the first balanced object, aware of strings).
  - Validates it with `PlannerOutputSchema` (in `@ai-harness/shared`; enums tolerate case).
  - Checks the dependency graph (`validatePlannerGraph`): duplicate refs, unknown refs or keys, self-dependencies and cycles.
  - Returns readable errors, which become the retry prompt.
- **`services/tasks.ts`, `TaskService`:** owns plans and tasks.
  - **Keys** come from the project slug (`todo-app` gives `TA-1`).
  - **Planner output** is created with refs resolved to task ids. A dependency may also name an existing task key.
  - **Status changes** go through `assertTransition`, and each one is written to `task_status_history`.
  - **Dependencies** are cycle-checked.
  - **Split:** dependents wait for every part.
  - **Merge:** content is combined and dependents are re-pointed.
  - **Reorder** and subtasks.
  - **Plan status:** a plan is `APPROVED` once it has no draft tasks left.
  - **New plans:** a new plan version supersedes the previous _draft_ plan and drops its draft tasks. Approved plans and tasks are kept.
- **`services/runs.ts`, `RunRecorder`:** every agent run gets a row in `agent_runs` (prompt, engine, session, tokens, cost, result). Its events go to `run_events`, with streamed text deltas coalesced and inserts batched, and its usage to `usage_records`. Live `run.event` and `run.finished` events go to `run:<id>` and `project:<id>`. The Phase 5 pipeline reuses it.
- **Restarts:** runs and planner messages left running by a restart are marked failed when the daemon boots.

## Orchestrator (Phase 5)

- **`services/orchestrator/orchestrator.ts`, `Orchestrator`:**
  - **Scheduler.** `tick()` runs on task and settings events (debounced) and every 3 s. It re-enters safely. Each tick, per project:
    1. `promote`: APPROVED or BLOCKED tasks go to QUEUED once every dependency is DONE. Otherwise they become BLOCKED with "Waiting for …" or "Dependency … failed". Skipped while the project is paused.
    2. `recover`: active tasks with no driver (after a restart) resume at their current step.
    3. `startQueued`: starts tasks by priority, then order, up to the project limit (`project_settings.max_concurrent_tasks`, or `concurrency.maxTasksPerProject`).
  - **Drivers.** One per running task, looping on the task's status:
    - `develop`: creates the worktree (merging unmerged dependency branches in PR mode), runs the developer, and commits.
    - `review`: the reviewer returns `ReviewOutputSchema` JSON; the verdict and comments are saved.
    - `test`: the tester returns `TestOutputSchema` JSON, then `runProjectChecks` runs install, build and test; a test result is saved.
    - `fix`: guarded by `maxFixLoops`. Sources are review, tests, human or pull_request (it first recreates the worktree, since opening the PR removed it).
    - `document`: the documenter returns `DocOutputSchema` JSON, and the report and memory are written.
    - `finalize`: merges, opens the PR, or pushes a follow-up to the PR already open, serialised per project.
  - **PR follow-ups (`pr-follow-up.ts`).** `PullRequestFollower` polls the open PRs recorded in `pipeline_state.pr` (state, checks, reviews; with back-off on rate limits and errors). New failures or trusted review comments call `followUpPullRequest`, which moves the task DONE → FIXING. While it is being fixed, tasks that depend on it and haven't started wait again.
  - **`runRole`.** Records each run through `RunRecorder`. It:
    - commits after code-writing roles (secret files dropped) and stores per-run files and diff
    - validates JSON outputs, retrying with error feedback (in the same session when supported)
    - retries transient failures once
    - pauses on QUOTA_EXPIRED or RATE_LIMIT (`resumeAt` comes from the engine error) and on AUTH_EXPIRED
    - delivers steering messages by aborting the current run and resuming the session with your note
  - **State.** Pipeline state lives in `tasks.pipeline_state`: base commit, fix source, active role/engine/run, sessions per role, notes, last review/test ids, awaiting-merge-review flag, conflict links and merge commit. All of it is in the database, so a restart loses nothing but the in-flight run, and that step is re-run.
- **`services/orchestrator/git-ops.ts`:**
  - `ensureWorktree` (reused if it already exists), `mergeBranchesInto`, `commitAll` (never secrets), and `diff` (numstat, name-status and patch).
  - `mergeIntoWorking`: a normal merge in the checkout if the working branch is checked out and clean. Uncommitted changes give `dirty`. Otherwise `merge-tree --write-tree`, then `commit-tree`, then `update-ref`. A conflict reports the paths.
- **`services/orchestrator/verify.ts`:** runs the project's install, build and test commands through a shell in the worktree (15-minute timeout each, tail of the output kept).
- **`services/orchestrator/prompts.ts`:** one prompt builder per role. Each has a `# Role: …` header, a shared context block (project, memory, task, completed dependencies, your messages), worktree rules, and a strict JSON contract for the reviewer, tester and documenter.
- **State-machine additions:**
  - DOCUMENTING or NEEDS_HUMAN → BLOCKED (merge conflict handed off)
  - BLOCKED → DONE (merged through the conflict-resolution task)
  - NEEDS_HUMAN → DONE (merge approved)
  - DONE → DRAFT (merge reverted and the task reopened; only through `revert`). The old branch is deleted: rebuilding on it would silently drop the reverted commits from the next merge.
  - FAILED or NEEDS_HUMAN → the step being retried

## Usage and quota (Phase 6)

- **`lib/cost.ts`:** decides each run's cost. The CLI-reported cost wins. Otherwise it is estimated from `settings.pricing[model]` or `settings.pricing[engineId]` (stored with `cost_source = estimated`), and otherwise recorded as `none`. `RunRecorder` and engine test runs both use it.
- **`services/usage.ts`:** SQL aggregations over `usage_records`. Day and week buckets use local time. Breakdowns join projects and tasks. The windows view combines `engines.usage_windows` (from Claude's rate-limit events) with your configured `window_token_limit` / `window_hours`.
- **Orchestrator:**
  - `pauseFor` writes a `checkpoints` row: step, role, engine, CLI session, branch, last completed step, partial output and resume time. It also stores `pipelineState.resumeHint`.
  - With no reset time, `resumeAt = now + min(initial × 2^probe, max)`, and `quotaProbe` resets once a step succeeds.
  - Each tick runs `resumePaused()`:
    - due quota pauses re-check the engine with `refresh`. If it is still exhausted with a known reset time, the pause is rescheduled; otherwise the task goes back to its step.
    - auth pauses resume once the engine is `ACTIVE`.
  - `runRole` uses the hint to resume the session with a "continue where you left off" prompt, or to rerun with the partial output when the engine can't resume.
  - `fallbackFor(project, engine)` swaps the role to the fallback engine on a quota error instead of pausing.
  - `startQueued` skips tasks whose developer engine is exhausted, and records why.

## Run, terminals and errors (Phase 7)

- **`services/run-service.ts`:** the project's dev server(s): the single run command, or each entry of `commands.services` (frontend, API, worker…), each started as `bash -lc <command>` in its own `run` PTY (via `TerminalService`) in its folder, with `PORT` set to its declared port. Declared ports are probed on IPv4 and IPv6 loopback before anything starts, and AI Harness's own ports are refused, so a clash is reported on that service instead of becoming a crash loop; `EADDRINUSE`-style output is flagged too. Each service's first local URL becomes its URL (ignoring URLs on another service's port); with none it counts as running after 4 s and falls back to its port. The overall status and preview URL (a web/frontend service, else the first) are mirrored to `projects.running_status` and broadcast as `project.run`, plus one-shot build, test and install terminals and interactive shells. Deleting a project kills its terminals.
- **`services/onboarding/command-advisor.ts`:** "Suggest with AI". A read-only Planner-engine run (falling back to any signed-in engine) reads the project and answers with JSON: install/build/test/lint, either one run command or several services with non-clashing ports, and notes. The answer is validated with the shared schemas and kept in memory until the user applies (a normal `PATCH` of `commands`) or dismisses it. When a task finishes and the project still has no run command, the deterministic onboarding analysis runs again to fill the gaps.
- **`services/errors/matchers.ts`:** pluggable matchers, each a function of the current line and the recent lines. `OutputScanner` buffers PTY chunks into lines, strips ANSI codes, keeps the last 80 lines for excerpts and reports each detection once per terminal. Besides TypeScript, JS exceptions, Python tracebacks, Go, Rust, Java (which already covers Kotlin's own `e: file:///…kt` compiler errors), failing tests and bundler errors, mobile build output is covered the same way: Xcode/Swift/Objective-C compiler diagnostics, signing/provisioning and scheme errors, and `xcrun`/`xcode-select` toolchain errors (`xcode`); Gradle's `FAILURE`/`* What went wrong:` banner, dependency-resolution failures, missing `ANDROID_HOME`/`JAVA_HOME`, and `adb`'s own device-offline/unauthorized errors (`gradle`); `flutter analyze`'s bullet-separated format, the Dart front-end compiler's `file:line:col: Error:` format, and pub's dependency version-solving failures (`flutter`); Metro's `error: file: message (line:col)` bundling format and its module-resolution errors (`metro`); and the Expo CLI's `CommandError:` wrapper (`expo`). None of these are a separate pipeline — they're entries in the same `MATCHERS` array, matched with the same first-match-wins, one-scanner-per-terminal mechanism as everything else here.
- **`services/errors/error-service.ts`:** listens to `terminal.output` and `terminal.exit` for project terminals, and to `task.status_changed`. Errors are upserted by `(project, fingerprint)`, where the fingerprint is a hash of matcher, file and the message with numbers and quoted values normalised. A non-zero exit of a run terminal is recorded only when nothing more specific was found and the stop wasn't deliberate. Failed tasks are recorded with the fingerprint `task:<id>`.
- **Fix tasks:** `fix()` creates an approved follow-up task (`origin = error`, `source_error_id`). The orchestrator runs its first step with the **Fixer** role and `fixerPrompt(source: 'error')`, then the usual Review → Test → Document → Merge. The task finishing resolves the error; cancelling it reopens it.
- **`services/files.ts`:** the read-only Code tab. The tree is `git ls-files --cached --others --exclude-standard`. Reads are confined to the project, refuse `.git/` and anything matching the secret-file pattern, cap at 1 MB and flag binaries.

## Issue trackers via MCP (Phase 8)

- **`services/mcp/mcp-service.ts`:** MCP servers using `@modelcontextprotocol/sdk` clients (`StdioClientTransport` with `getDefaultEnvironment()` plus the configured env and stderr captured for errors; `StreamableHTTPClientTransport`; legacy `SSEClientTransport`). Secret env vars and headers live in `SecretStore` under `mcp:<id>:<env|header>:<key>`, and the row stores `secret:<name>`. Connections are pooled per server, closed after 2 minutes idle or on config change, and reconnected once if dropped. Tool results are parsed from `structuredContent` or JSON text.
- **`services/pms/normalize.ts`:** the provider-agnostic part. Argument templates, locating the issue list in any JSON result, normalising issues with candidate field paths (overridable per connection), client-side filters, and tool-map detection from tool names and input schemas.
- **`services/pms/presets.ts`:** provider presets (GitHub Issues, Jira, Linear, Asana, ClickUp, Azure DevOps, Trello, custom). They are suggestions: the UI lists the server's real tools, and `detect` only keeps preset tools that exist.
- **`services/pms/pms-service.ts`:**
  - **Sync:** list → normalise → filter. A new open ticket becomes a DRAFT task (`origin = pms`, `pms_connection_id`, `external_id`, `external_url`). Changes are detected by a hash of title, description and status stored in `pipelineState.pmsSeen`. Drafts follow their ticket, or are cancelled when it closes. For approved or active tasks the change is stored as `pipelineState.pmsConflict` (raised once per version) and resolved by the user: apply updates the task and steers the agent, or cancels a closed ticket's task.
  - **Enrichment:** `PlannerService.enrich()` queues `regenerate_task` runs after any running Planner job.
  - **Write-back:** a per-task queue on `task.status_changed`. It moves the ticket to the external status mapped to the new task status, and comments on DONE (documenter summary, PR or branch, fix loops, tokens, cost, time) and on FAILED. Cancellations that came from the tracker aren't echoed back.
  - **Polling:** every 15 s, mappings whose interval has elapsed are synced.

## Spreadsheets as a task source

- **`services/sheets/read.ts`:** reads a Google Sheet through its CSV export URL (shared or published sheets; no Google sign-in), or an `.xlsx` (ExcelJS) / `.csv` / `.tsv` file, re-read on every sync. Headers are matched to task fields by name (or explicit overrides); priority accepts words, P-levels and numbers. Rows are normalised and sorted by priority level, then rank, then sheet order, with finished rows last. A row's id is its ID column, else a hash of its title.
- **`services/sheets/sheet-service.ts`:** `sheet_sources` rows link a sheet to a project. Sync reuses the imported-task machinery (`tasks.createImported` with `pms_connection_id = sht_…` and the row id as `external_id`, change hash in `pipelineState.pmsSeen`). New rows become tasks with the sheet's priority, size, type and acceptance criteria. With `autoStart` they are approved straight away, or after Planner enrichment with `autoEnrich` (the sheet's priority is kept), and the orchestrator picks them up highest priority first. Drafts follow edits and are cancelled when marked done; edits to approved or active tasks become a `pmsConflict` resolved like tracker tickets. Polling runs every 15 s for sources whose interval has elapsed.
- **Costs:** `UsageService.projectCost()` returns all-time usage for the Overview's cost card, plus a forecast: for each open task, the average cost of finished tasks of the same size (else the overall average) minus what it has already used.

## Schedules

- **`services/schedules/schedule-service.ts`:** `schedules` rows hold the days, local time and `next_run_at`. Every 15 s (and at startup) due rows are started; `next_run_at` moves to the next future slot before the run, so a slot never runs twice and slots missed while the daemon was off collapse into one. Paused and archived projects are left due. `next-slot.ts` computes slots from calendar fields, which keeps the wall-clock time across daylight-saving changes.
- **Checks** reuse `runProjectChecks` in a detached worktree (`worktrees/<project>/schedule-<id>`) of the working branch's last commit, one at a time, removed afterwards. Tasks have `origin = schedule`; `last_task_id` is what prevents duplicates.

## Git tab

- **`services/git-manager.ts`:** reads the project folder's repository with plain `git` (`status --porcelain=v2`, `for-each-ref`, `rev-list --left-right --count`, `worktree list`) and joins it with tasks: a task's own branch (`branchName`, deleted after merge), where it merges (`baseBranch`) and where it landed (`pipelineState.mergedInto` / `mergeCommit`, or `pullRequestUrl`). That gives "work by branch" even after task branches are gone, and commits are linked to tasks by their key or merge commit.
- **Actions** (switch, create, delete, merge, set the working branch, commit, fetch/pull/push, pull request, abort) only touch the project folder and branch refs; agents keep their own worktrees, so branches checked out there can't be switched to or deleted. Manual merges reuse the orchestrator's `mergeIntoWorking` and run under its per-project merge lock (`withMergeLock`), so they never race an agent's merge. Commits never include secret files. Remote commands run with `GIT_TERMINAL_PROMPT=0` (and SSH in batch mode) so they fail instead of hanging. GitHub remotes get the connected token through env-only config, as for clone and PR pushes.
- Each action emits `project.git`; the web app also refetches on `task.status_changed`, because agents create, merge and remove task branches as tasks move.

## Memory and docs (Phase 9)

- **`services/memory.ts`:** `memory_entries` with scopes `global` (preferences), `project` (onboarding facts, Documenter knowledge, your entries) and `task` (the Documenter's summary of each finished task).
  - **Prompt selection:** `forPrompt(project, query, budget)` scores each entry. Pinned +100, global +50, always-relevant kinds +20, word overlap with the task (stop words removed, light stemming) ×10, plus up to +1 for recency. It keeps entries that are always relevant or share a word with the task, and fills the `memory.maxPromptChars` budget in score order. The orchestrator queries with the task's title, description, criteria and affected areas; the Planner with the requirement, instructions and referenced files.
  - **Mirror file:** changes (including onboarding finishing and tasks reaching DONE, which is when the Documenter writes) schedule a debounced rewrite of `.ai-harness/memory.md` in the project folder. The file is excluded via `.git/info/exclude` (`lib/project-data-dir.ts`, shared with the Planner's attachments) so it never makes the checkout dirty for merges.
  - **Handoff notes** (`services/handoff.ts`): `.ai-harness/PROJECT.md` and `.ai-harness/tasks/<KEY>.md`, rebuilt (debounced) on task, plan, memory and error events and once at startup. Before each role run, `Orchestrator.runRole` calls `prepareRun`, which refreshes the task's file, copies the notes into the worktree (`.ai-harness/` is excluded through the shared `info/exclude`, so `commitAll` never picks it up) and appends a prompt section pointing at them. When the previous run on the task used a different engine, it also inlines the last runs' summaries, the latest review and the latest tests. Setting: `memory.handoffFiles`.
- **`services/docs.ts`:** task reports from `documents`, plus Markdown files found with `git ls-files` (up to 4 levels deep, no vendored or build folders) read live through `FileService`, so the same path and secret guards apply. `exportAll` concatenates them with a table of contents and headings shifted down one level.
- **PDF:** the web app's `/projects/[id]/docs/print` renders the document(s) and opens the browser's print dialog. Print CSS hides everything except `.print-root`.

## Safety and hardening (Phase 10)

- **Guard (`services/safety.ts`, `safety/classify.ts`).**
  - At startup the daemon writes `~/.ai-harness/bin/ai-harness-guard.mjs`. Engines whose adapter sets `supportsGuard` (Claude Code) get a per-run guard from `EngineRegistry`: `--settings '{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"<node> <guard>","timeout":900}]}]}}'` plus `AF_GUARD_URL` and `AF_GUARD_TOKEN` in the CLI's environment. The token is revoked when the run ends, which also expires its pending approvals.
  - The hook posts each tool call to `/api/safety/check`. `classifyTool` returns allow, confirm or deny:
    - Bash command rules: destructive deletes, disk and power commands, push/sudo/pipe-to-shell, secret files, environment dumps, and writes outside the root.
    - File tools must stay inside the run's cwd (the task worktree).
    - Commands mentioning the safety API are denied.
  - Confirmations create an approval, broadcast as `safety.approval`. The hook polls `/api/safety/wait` (about 20 s long-polls) until you answer or 10 minutes pass. Exit code 2 blocks the call and tells the agent why. If the daemon can't be reached, the hook fails closed.
- **Redaction (`safety/redact.ts`).** `RunRecorder` (every run event before it is stored or broadcast) and `TerminalService` (PTY output before scrollback and broadcast) apply a redactor. It masks the decrypted values in `SecretStore` (cached until a secret changes) and common token shapes. It follows `settings.safety.redactSecrets`.
- **Restart recovery.** At boot, `Orchestrator.start()` looks at the latest run of each active task. If it was cut off by a shutdown or crash, it writes a checkpoint and sets `resumeHint`, so the step continues the same CLI session (or reruns with the partial output).
- **Agent tools (`services/agent-tools.ts`, `routes/agent-mcp.ts`).** The per-run guard also carries `mcp: { url: <daemon>/mcp, headers: { x-ai-harness-guard } }`. The Claude adapter adds `--mcp-config` (an `http` server named `ai-harness`) and allows `mcp__ai-harness` in every permission mode. Each POST builds an `McpServer` scoped to the token's session (project, task, role) and serves it through a stateless `StreamableHTTPServerTransport`. Memory the agents add is stored with `source = 'agent'` and tagged with the task key.
- **Fixing failed tasks.** `Orchestrator.fixFailed` sets `fixSource = 'failure'` with the failure as `failureNote`, resets the fix-loop count and moves the task to FIXING. The Fixer prompt gets the failure, and the fix then goes to review. `ErrorService.fix` routes pipeline-failure errors there (via `setTaskFixer`) instead of creating a separate fix task. Cancelling a fix reopens its errors.
- **Virtualized logs.** Run logs in the task drawer render through `components/virtual-log.tsx` (TanStack Virtual, measured rows, follow-tail) and stream live while a run is active. Terminals use xterm's own virtualized buffer.

## Web app

- **Providers:** `next-themes` (light, dark or system), TanStack Query, `TooltipProvider`, `LiveProvider` (owns the WebSocket and maps events to cache updates and toasts), and Sonner toasts.
- **Shell:**
  - A collapsible sidebar (⌘B) with a live connection pill.
  - A top bar with the ⌘K command palette and the theme switch.
  - "g then key" navigation (`g p` for Projects, `g s` for Settings).
  - An animated banner whenever the daemon is unreachable.
- **Pages:**
  - New-project wizard (`/projects/new`): one flow for starting from scratch and one for attaching an existing project. It has a side stepper, validates each step, checks paths live, and lets you connect GitHub without leaving the wizard.
  - Project page (`/projects/[id]`): live onboarding status, editable commands showing where each was detected, stack, conventions, structure, git state, env file names, requirements, per-role engine overrides, and removal with a typed confirmation.
  - Project workspace: run controls in the header (Run, Stop, Restart and a menu for build, test and install); **Preview** (iframe of the detected URL, editable); **Code** (git-aware file tree and read-only Monaco, served from `public/monaco`, which `scripts/copy-monaco.mjs` copies from `node_modules` before `dev` and `build`); and a resizable bottom panel with **Terminals**, **Errors** (count badge, Fix with agent, ignore, resolve, jump to file) and **Activity**.
  - Project Docs tab: project Markdown and task reports, rendered, with Markdown download, PDF via the print view, and export of everything. Memory tab: project knowledge and completed-task notes with search, kind filter, pin, edit and delete. Settings: global preferences and the mirror-file toggle.
  - Integrations: issue-tracker connections (provider presets, MCP server picker or "New server" pre-filled from the preset, a tool-map editor with auto-detect, field paths and a live preview), MCP servers (stdio/HTTP/SSE, env and header editor with write-only secrets, test, tool list), and GitHub.
  - Project Overview → Issue tracker: links with status mapping, filters, polling, write-back and enrichment toggles, Sync now and the last result or error. Imported tasks show their ticket id on rows and cards; the task drawer links to the ticket and shows tracker changes to apply or dismiss.
  - Agents & Accounts (`/agents`): one card per engine.
    - Status pill (with a reset countdown when a limit is hit), version and account.
    - Usage-window bars.
    - Install command and guide when the engine isn't installed.
    - Login dialog with an embedded xterm, and a test-run dialog that streams live events.
    - Configuration: enabled, default model, executable override, API key, logout.
    - Custom CLI engine editor.
  - A global engine banner for expired sessions or exhausted usage on engines that default roles use.
  - Project workspace (`/projects/[id]`): the requirement chat on the left (collapsible; a tab on narrow screens), with **Plan & Tasks** and **Overview** tabs.
    - The chat shows markdown messages, clarifying-question cards with clickable answers, plan cards, error cards with Try again, a live "Planner is working" bubble streaming tool steps, and a composer with intent, `@`/`#` autocomplete, attachments and editing.
    - Plan & Tasks shows the plan summary and List, Board and Graph views, with multi-select approve and merge, plus a task drawer that autosaves edits and handles dependencies, subtasks, engines, traceability, history, split, regenerate and delete.
    - **Pipeline UI:**
      - a build bar with run counts and Pause / Resume building, plus live agent activity
      - a progress bar on each task row and card: active role, cost, fix loops, pause countdown, blocked reason, PR link
      - in the task drawer: a step tracker, context-sensitive controls (pause, resume, cancel, retry, approve-merge, request changes, message the agent), and Activity (runs with streamed logs), Changes (diff viewer), Review & tests and Report tabs
  - Projects dashboard: cards show source, stack, task progress, run status, an error badge and last activity.
  - Settings: a draft-and-diff form that sends only changed fields, validates client-side with the shared schema, and picks up changes made elsewhere live.

## Mobile application support

Added after the phases above (feature #100889) — not part of their original numbering, so it's documented here as its own section rather than inserted into their history. Detection (which framework a project is, app vs. library, `mobileProjects` metadata) is Milestone 1 work in `services/onboarding/analyzer.ts`; this section covers execution — building, installing, launching and diagnosing a mobile app on a device, on top of that detection.

### 1. Shared Runner architecture and framework strategies

- **`services/mobile/runner-strategy.ts`:** the `RunnerStrategy` interface every framework implements, in one of two shapes (a strategy uses one, never both):
  - **Single-command retargeting** (Flutter): `matches`/`withDevice`/`readyPattern`/`reloadKeys`. There's one CLI invocation (`flutter run …`) that already knows how to target a device via a flag; `RunService` rewrites it and watches its terminal output for a ready pattern, the same as an ordinary dev server.
  - **Native build → install → launch** (Android, iOS, React Native/Expo on Android): `buildCommandForDevice`/`afterBuild`. There's no single retargetable command — a build runs as a normal terminal command (so real Gradle/xcodebuild output stays visible), and once it exits 0, `afterBuild` installs and launches on the device as a plain daemon-internal step (not a terminal) — the same pattern `MobileService.launchEmulator()` already used before any of this existed.
  - `isProject(ctx: RunnerContext)` decides whether a strategy applies at all, from `{ localPath, mobileProjects }` — never by re-scanning the filesystem; `mobileProjects` is the project's own onboarding-detected metadata, reused as-is.
- **`services/run-service.ts`** registers `STRATEGIES = [FLUTTER_STRATEGY, ANDROID_STRATEGY, REACT_NATIVE_STRATEGY, IOS_STRATEGY]` and is the only file that knows about all of them together:
  - `definitions()` (async) resolves which strategy applies for a picked device, either rewriting the configured command (Flutter) or asking the native strategy to build fresh service definitions from scratch, ignoring whatever `commands.run` holds.
  - `ProjectRun.deviceStrategy` is resolved once in `start()` and read by `launch()`/`onOutput()`/`onExit()` instead of re-matching a command string each time — necessary because a native build command (e.g. `./gradlew assembleDebug`) has no retargetable shape to match against at all.
  - `onExit()`: for a native strategy, exit code 0 means "build succeeded, installing/launching now" (not "stopped") — it calls `afterBuild()` and patches the service to `running`/`crashed` based on the result, instead of the generic "exit 0 → stopped" rule used everywhere else.
  - `onOutput()`: a native strategy has no `readyPattern` at all (readiness comes from the exit code, not printed text) — guarded with `strategy.readyPattern?.test(text)`.

### 2. Native Android build/install/launch (`services/mobile/android.ts`, `android-runner.ts`)

- Module resolution (`resolveAndroidModule`) picks the one `mobileProjects` entry with `framework: 'Android'`, `projectType: 'app'` — zero or several is a structured, actionable error, never a guess.
- Gradle wrapper resolution (`resolveGradleWrapper`) checks the module's own folder for a wrapper first (a nested, independent Gradle project elsewhere in a monorepo), then the overall project root with a Gradle-path-qualified task (`:app:assembleDebug`) — never a bare `gradle` fallback. A root-level Android entry (`path: '.'`) means "this repo is one Android project," not that `build.gradle` is literally at the root — the conventional `app/` subfolder (Android Studio's own default layout) is checked first for both the wrapper and the build output.
- Build is always `assembleDebug` — the one task guaranteed to exist on any standard Android app module, deliberately not guessing a product flavor or variant.
- `findDebugApk` searches `app/build/outputs/apk` then `build/outputs/apk` under the resolved module; **several** debug APKs found (several product flavors) is a structured ambiguity error, not an mtime-based pick; a release APK with no debug one present is also an error, never a silent fallback.
- `readApkManifest` reads the built APK's `applicationId` and launchable activity via `aapt`/`aapt2 dump badging` (resolved from `$ANDROID_HOME/build-tools/<version>/`, newest version first) — several `launchable-activity` lines is a structured ambiguity error, not "pick the first."
- `installAndLaunch` runs `adb install -r <apk>` then `adb shell am start -n <applicationId>/<activity>` — argv arrays via `execFile`, no shell string interpolation.

### 3. Native iOS: simulator and physical-device build/install/launch and screenshot (`services/mobile/ios.ts`, `ios-runner.ts`)

Two entirely separate execution paths sharing only project/scheme/configuration resolution — a **simulator** path (`xcrun simctl`, unchanged from before) and a **physical-device** path (`xcrun devicectl`, added for feature #100889's WS-9 physical-iOS phase). `resolveIosTarget(deviceId)` in `ios-runner.ts` is the only place that decides which one a picked device id actually is, and it always re-verifies against each tool's own real, current device list (`isKnownSimulator`/`listPhysicalDevices`) — a client-claimed `kind` (`'ios'` vs. `'ios-physical'`) is informative for routing and UI labels, but never trusted on its own; a physical-device id can't be routed into the simulator strategy (or vice versa) just because something claimed it was one.

- `resolveXcodeTarget` prefers a single `.xcworkspace` over a `.xcodeproj` (the CocoaPods convention: building the bare project would skip Pods) — several of either, or neither, is a structured error. `resolveBuildPlan` lists schemes/configurations via real `xcodebuild -list -json`; several schemes, no schemes, or no `Debug` configuration are each a structured, actionable error — never a guess. Both are shared by the simulator and physical-device paths unchanged.
- Builds always pass an explicit `-derivedDataPath` under the project's own `build/` folder, so the built `.app` ends up at a predictable, inspectable location instead of Xcode's own shared, unpredictable DerivedData — `Build/Products/Debug-iphonesimulator/*.app` for a simulator build, `Build/Products/Debug-iphoneos/*.app` for a physical-device build (`locateBuiltApp`'s `sdk` parameter picks the right one). <!-- gforge:allow -->
- **Simulator:** `installAndLaunch` boots the simulator if it isn't already (`ensureBooted`, via real `xcrun simctl list devices --json`), then `xcrun simctl install`/`launch`.
- **Physical device:** `listPhysicalDevices()` parses real `xcrun devicectl list devices -j <file>` JSON (devicectl's own documented scripting interface — its human-readable stdout is never parsed) into `IosPhysicalDeviceDto[]`, filtered to `hardwareProperties.platform === 'iOS'` (so a paired Apple Watch in the same output is never treated as a candidate). Each entry carries **two different Apple identifier namespaces for the same device** — `identifier` (devicectl's own id, what every `devicectl device …` subcommand's `--device` flag needs) and `udid` (the hardware UDID xcodebuild's `-destination id=<udid>` needs instead) — never interchanged. `buildCommandForPhysicalDevice` targets `-destination "platform=iOS,id=<udid>"` with Xcode **Automatic Signing** (`-allowProvisioningUpdates CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM=<id> PRODUCT_BUNDLE_IDENTIFIER=<id>`) — the Team ID is read from the daemon's own environment (`AI_HARNESS_IOS_DEVELOPMENT_TEAM`), never guessed, hardcoded or discovered from keychain/account state (that would mean touching signing credentials, explicitly out of scope). `physicalDevicePreflight` checks paired/connected/Developer-Mode/lock state before every build and every install+launch, so a disconnected or locked device fails with an actionable reason instead of a raw devicectl error; `installAndLaunchPhysical` then runs `xcrun devicectl device install app`/`device process launch`. `locateBuiltApp`'s optional `expectedBundleId` cross-checks the built app's actual `CFBundleIdentifier` against the configured one before installing anything — a mismatched build is refused, never installed anyway. <!-- gforge:allow -->
  - **Bundle-identifier isolation** (`resolveBundleIdentifier`): `AI_HARNESS_IOS_BUNDLE_ID` is a single, host-wide daemon setting (configured once, for whichever project is being used to validate physical execution) — it must never be able to silently reassign an **arbitrary other** project's own app identity just because that env var happens to be set. Before every physical build, `resolveBundleIdentifier` reads the project's own currently-configured `PRODUCT_BUNDLE_IDENTIFIER` via a real, read-only `xcodebuild -showBuildSettings` call: if the project has none yet, the env var supplies one; if the project's own already matches it, nothing changes; if the project already has a **different** one, the build is **refused** with a structured error naming both identifiers — never silently overridden. `buildCommandForPhysicalDevice` is always given this resolved value, never the raw env var directly.
- Screenshot mirroring: `MobileService.iosScreen(udid)` calls `xcrun simctl io <udid> screenshot` — **simulator only**; there is no equivalent for a physical device (see the acceptance matrix, §9, and the interactive-preview note below).

**Physical-device interactive preview (screen mirroring, input forwarding) is a separate, still-unresolved question.** `devicectl list devices`' capability list includes `View Device Screen` (`com.apple.coredevice.feature.viewdevicescreen`) — this is what Xcode's own "Devices and Simulators" window uses for its live screen preview, confirming the underlying CoreDevice protocol supports it — but `devicectl`'s public CLI has no subcommand exposing it (its full top-level subcommand set is `device`, `diagnose`, `list`, `manage`; none offers a screenshot/stream verb). Building this would most likely mean a separate native macOS capture application talking to the private CoreDevice/Xcode frameworks directly, not something reachable by shelling out to `devicectl` — a materially different kind of engineering effort from execution (build/install/launch), which is implemented. Execution and interactive preview are tracked as separate acceptance rows in §9 and must not be conflated.

### 4. React Native and Expo (`services/mobile/react-native.ts`, `react-native-runner.ts`)

A bare React Native project's `android/` folder (and a _prebuilt_ Expo project's, after `expo prebuild`) is itself an ordinary Android Gradle project — `resolveNativeAndroidModule` builds a synthetic `MobileProjectInfo`-shaped object pointing at that folder and hands it to **android.ts's existing functions unchanged** (`buildCommand`, `findDebugApk`, `readApkManifest`, `installAndLaunch`) — none of that logic is duplicated. The only React Native/Expo-specific code is: resolving which `mobileProjects` entry is the app (`resolveReactNativeModule`), and distinguishing **managed** Expo (no native folders at all — declined with a message pointing at `expo prebuild`/EAS Build, never a guessed local Gradle/Xcode command) from **bare or prebuilt** (has a real `android/` folder, detected via `command-advisor.ts`'s `detectNativeFolders`, exported for this reuse) — the latter is handled identically to native Android. iOS execution for React Native/Expo is **not implemented** (refused with a clear "not implemented yet" message, not attempted or guessed).

### 5. Host capability detection (`lib/host-capabilities.ts`)

Probes `flutter`, `adb` (via the same `platformToolsDirs()` Android mirroring already used), a JDK, and Xcode (macOS-only; reports "requires macOS" rather than "not installed" elsewhere) — once per daemon start, cached, not re-probed per request or per command. Gradle itself is deliberately **not** probed as a host capability: a project's own wrapper is what's actually invoked, a per-project check already covered by `command-advisor.ts`, not a host one. Exposed via `GET /api/mobile/host-capabilities` and shown in `commands-card.tsx`'s `HostCapabilitiesPanel`, gated behind a detected root mobile project so an ordinary web project never sees it — distinguishing available, missing, platform-incompatible (Xcode off macOS), and not-needed-for-this-project tools.

### 6. Shared DevicePicker and device discovery APIs

One frontend contract for every framework, not a picker per framework:

- `device-store.ts`'s `deviceCapabilityFor(project)` returns `{ kind: 'flutter' | 'android' | 'ios', label }` or `null`, derived from `project.isFlutter` first, then the root `mobileProjects` entry's framework (Android → `'android'`; React Native/Expo → `'android'` too, since their device-run targets Android the same way; iOS (Xcode) → `'ios'`). This is a **project-level** capability (does this project have an iOS target at all) — separate from the **device-level** distinction below.
- `device-picker.tsx`'s `DevicePicker` has three internal data hooks (`useFlutterDeviceList`/`useAndroidDeviceList`/`useIosDeviceList`, one per backend) feeding one normalized `DeviceList` shape and one rendering path. Flutter's hook is its pre-existing query/boot-polling/`launchEmulator` logic, unchanged; Android/iOS are thinner, read-only lists. `useIosDeviceList` merges **two** separate lists/tools into one picker list: simulators (`kind: 'ios'`) and connected physical devices (`kind: 'ios-physical'`, filtered to `connected: true` — a paired-but-disconnected device isn't offered, and reappears automatically once reconnected since the list re-fetches on every open). `DeviceKind`/`RunDeviceDto.kind` carries this distinction end-to-end so the UI (device icon, "Simulator" vs. "Physical device" label, the Preview tab's mirroring-vs-"not available yet" branch) can tell them apart — this is a typing/UX aid only; the actual simulator-vs-physical routing decision is always re-verified backend-side (§3), never trusted from this field alone.
- Backend device lists: `GET /api/mobile/devices` (Flutter's own `flutter devices`, pre-existing), `GET /api/mobile/android/devices` (reads `adb devices -l` **directly**, since a native Android/React Native project can't rely on Flutter being installed at all; `parseAdbDevicesL` tags a device as an emulator from Android's own universal `emulator-<port>` serial convention, never a physical one), `GET /api/mobile/ios/simulators` (§3's `listSimulators`), `GET /api/mobile/ios/physical-devices` (§3's `listPhysicalDevices` — no mirroring endpoint exists for these, unlike the simulator and Android screen endpoints).
- `runDeviceFor()` was generalized from a Flutter-only short-circuit (`if (!project.isFlutter) return null`) to actually forward a picked Android/iOS device to `api.runtime.start`'s `device` field — the single most important fix in this piece: before it, a visibly-working picker would have silently discarded the picked device for any non-Flutter project.

### 7. Mobile-aware orchestration and error handling

- `services/mobile/prompt-context.ts`'s `mobileGuidanceBlock(mobileProjects)` is a pure function reused by **both** `orchestrator/prompts.ts`'s shared `contextBlock()` (reaching all five pipeline roles through one integration point) and `planner/prompt.ts`'s `codebaseBlock()` — framework/app-vs-library-specific guidance (e.g. "tests are Dart, not Jest" for Flutter), built from the project's stored `mobileProjects` metadata, not live filesystem probes. Byte-identical to the pre-existing prompt text whenever there's no mobile project, the same regression-safety property already proven for `command-advisor.ts`.
- `services/errors/matchers.ts` gained five framework-specific entries in the **same** `MATCHERS` array used by every other language (no separate pipeline): `xcode` (Swift/Objective-C compiler diagnostics, signing/provisioning/scheme/toolchain errors, the `** BUILD FAILED **` banner), `gradle` (the `FAILURE`/`* What went wrong:` banner, dependency-resolution failures, missing `ANDROID_HOME`/`JAVA_HOME`, `adb`'s own device-offline/unauthorized errors — Kotlin's own compiler errors are already covered by the pre-existing `java` matcher, not duplicated), `flutter` (`flutter analyze`'s bullet format, the Dart front-end compiler's format, pub's version-solving failures), `metro` (Metro's bundling-error format, module-resolution errors), `expo` (the Expo CLI's `CommandError:` wrapper). All of this is automatically applied to every terminal `ErrorService` already scans, including the build terminals the Runner strategies above spawn — no new wiring was needed.

### 8. Safety boundaries and state-changing operations

- `safety/classify.ts`'s `classifyCommand` — which only ever intercepts an **agent's own Bash tool calls** via the `PreToolUse` hook, not daemon-internal code — gained rules for `adb install/uninstall`, `adb shell pm install|uninstall|clear|enable|disable|grant|revoke`, `adb shell am start|force-stop|kill|broadcast|monkey`, `adb shell input`, `adb reboot` (classified _before_ the pre-existing generic host-shutdown deny rule, which would otherwise have treated a device reboot as if it shut down the host machine), `./gradlew install*`/`uninstall*`, `xcrun simctl install|uninstall|launch|terminate|erase`, `xcrun devicectl device install|uninstall`, `device process launch|terminate|signal`, `device reboot` (same before-the-generic-deny-rule treatment as `adb reboot`), `devicectl manage pair|unpair`, `react-native run-android`/`run-ios`, `expo run:android`/`run:ios`, and `flutter run`/`install` targeting an explicit non-web device. Quoting the whole remote command as one `adb shell "…"` argument is specifically handled — it would otherwise bypass every one of these rules. `devicectl`'s read-only discovery/diagnostics (`list devices`, `device info details|lockState`) are left to the default `allow`, same as `adb devices`/`simctl list`.
- This is **not** what protects `MobileService`'s or the Runner strategies' own install/launch calls — those are daemon-internal `execFile` calls triggered by a human clicking Run with a device picked, the same shape as `MobileService.launchEmulator()` already was. Their actual boundary is `http/security.ts`'s loopback-Host + Origin guard, applied to every daemon route including these, plus the device always being explicitly user-picked rather than auto-selected. A deliberate decision was made **not** to add extra confirmation specifically for native-framework device installs: it would be inconsistent with Flutter's own existing device-run, which already does build+install+launch with no confirmation step at all.
- **Re-audited specifically for the physical-iOS-device addition** (WS-9 Phase 2 review), by reading the actual code paths rather than assuming the paragraph above still held unchanged:
  - `registerLocalOnlyGuard` is installed as a Fastify `onRequest` hook **before** any route is registered (`app.ts`), with no per-path exemption anywhere in `http/security.ts` — it applies to `POST /api/projects/:id/run/start` and every `/api/mobile/*` route exactly as it does to every other route. Confirmed by reading `http/security.ts` and `app.ts`'s registration order directly, not inferred.
  - `installAndLaunchPhysical`'s `execFile` calls to `xcrun devicectl device install app`/`device process launch` do **not** happen inside that HTTP request at all — they run later, asynchronously, from `run-service.ts`'s build-terminal exit handler (`onExit` → `strategy.afterBuild()`), once the build itself has exited 0. There is no second HTTP request to gate at that point; the install/launch step's authorization is entirely inherited from the original `/run/start` call having already passed the guard, plus the device having been explicitly picked by a human — identical in shape to the pre-existing Android and simulator paths, not a new or different situation for physical hardware.
  - `classifyCommand`/`classifyTool` (`safety/classify.ts`) is confirmed, by grepping every import site in `src/`, to be consumed **only** by `services/safety.ts`'s agent `PreToolUse` hook — it has zero code path into `mobile-service.ts`, `ios.ts`, `ios-runner.ts`, or `run-service.ts`. It does not and cannot protect the daemon's own `installAndLaunchPhysical` calls; it protects a **different** surface entirely — an agent choosing to run `xcrun devicectl …` itself as a raw Bash tool call, which is exactly what this round's new classify.ts rules (above) cover. These are two separate, complementary boundaries (human-triggered Run button vs. agent-triggered shell command), not one mechanism doing both jobs.
  - **Remaining, explicitly accepted risk**: picking a physical device and clicking Run installs and launches a real app on real hardware with **no additional confirmation dialog** — same as Android/simulator, not a new relaxation introduced for physical iOS. This is mitigated by: the device must already be paired and Developer-Mode-enabled by the device's own owner (not something a remote attacker could satisfy), the loopback+Origin guard keeps the daemon unreachable from outside the local machine/configured web origin, and the bundle-identifier-isolation fix directly above prevents one project's run from silently reassigning another project's app identity on that device.

### 9. Current limitations and acceptance matrix

**Everything below is either unvalidated against real tooling, or intentionally unimplemented — neither is "done."**

| Area                                                                                       | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Flutter device-run                                                                         | Pre-existing, unchanged, continuously regression-tested at every checkpoint above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Native Android build/install/launch                                                        | Implemented, fake-tool-tested (`android.test.ts`, `android-run.test.ts`). **No real `gradlew`/`aapt`/`adb` build has been validated.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Native iOS simulator build/install/launch/screenshot                                       | Implemented, tested against a mix of fakes and this machine's **real** `xcodebuild -list -json`/`xcrun simctl list devices --json`/`PlistBuddy`. **No real Xcode project build has been validated end-to-end.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| React Native (bare) / Expo (bare, prebuilt) Android execution                              | Implemented, fake-tool-tested. **No real `react-native`/`expo` CLI has been exercised.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| React Native / Expo iOS execution                                                          | **Not implemented** — explicitly refused with a clear message, not attempted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Physical iOS device execution** (discovery, build/signing, install, launch, diagnostics) | **Implemented** (feature #100889, WS-9 Phase 2): discovery (`listPhysicalDevices`/`isKnownPhysicalDevice`, real `devicectl list devices -j` JSON), Automatic Signing build (`buildCommandForPhysicalDevice`: `CODE_SIGN_STYLE=Automatic`/`DEVELOPMENT_TEAM`/`PRODUCT_BUNDLE_IDENTIFIER`/`-allowProvisioningUpdates`, Team ID and bundle id read from `AI_HARNESS_IOS_DEVELOPMENT_TEAM`/`AI_HARNESS_IOS_BUNDLE_ID` — never guessed or hardcoded), install/launch (`installAndLaunchPhysical`, real `devicectl device install app`/`device process launch`), and pairing/connection/Developer-Mode/lock-state/bundle-id-mismatch diagnostics (`physicalDevicePreflight`, `locateBuiltApp`'s `expectedBundleId` check) — all unit- and routing-tested (`ios.test.ts`, `ios-run.test.ts`) against real devicectl JSON shapes captured from an actual connected device during discovery. **Not yet validated end-to-end against the real, physical iPhone 17 Pro** — that is WS-9 Phase 3, pending separate approval before any build/install/launch is actually run against it (tracked as its own item below). <!-- gforge:allow --> |
| **Physical iOS device interactive preview** (screen mirroring, input forwarding)           | **Not implemented, and still unresolved** — re-examined during WS-9 Phase 1 discovery: `devicectl list devices`' capability list does include `View Device Screen` (`com.apple.coredevice.feature.viewdevicescreen`, what Xcode's own Devices window uses), but `devicectl`'s public CLI exposes no subcommand for it at all (its full top-level set is `device`/`diagnose`/`list`/`manage`; none offers a screenshot/stream verb) — confirmed by listing its subcommands directly, not assumed. A real solution would most likely need a separate native macOS capture application talking to the private CoreDevice/Xcode frameworks directly, not something reachable by shelling out to `devicectl` — a materially different, separately-estimated kind of engineering effort from execution above. A separate acceptance category from the item above; must not be conflated with it or silently dropped.                                                                                                                                                                                                                    |
| **Physical iOS device real-hardware validation** (WS-9 Phase 3)                            | **Not started — requires separate, explicit approval before any build/install/launch runs against the real device.** Discovery (Phase 1) confirmed a connected, paired, Developer-Mode-enabled "iPhone 17 Pro" (devicectl id `A2C505EE-3C35-5C90-BF2B-DC7396326EBF`) and the Hardik Shah Apple Developer Team ID `ZUAXG9X8S4` from local Xcode project configuration (never from keychain/credentials). The exact proposed `xcodebuild`/`devicectl` commands for this real run must be reported and approved before execution, per the standing safeguards for this phase.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Shared `DevicePicker` (frontend, incl. the simulator/physical-device distinction)          | Implemented, typechecked and linted. **Not manually validated in a browser** — this is tracked as a standing, unresolved item, not satisfied by typecheck/lint passing. No automated frontend test exists for it (this app has no frontend unit-test infrastructure at all, a limitation predating this feature).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Host-capability panel (frontend)                                                           | Implemented, same caveat — not manually browser-validated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Error-matcher → real build-terminal wiring                                                 | Matcher logic itself is unit-tested directly; the two integration tests proving it fires from an actual spawned Gradle/Xcode build terminal are among the PTY-blocked tests below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| CI workflow (`.github/workflows/ci.yml`)                                                   | Exists, has never been run on real GitHub Actions (no dispatch capability in this environment). Its `typecheck` and `format:check` jobs would fail today from **pre-existing, unrelated** issues (one `tasks.test.ts` type error; 11 pre-existing formatting violations across files this feature never touched) — not caused by this feature, not fixed by it either.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Nine PTY-sandbox-blocked integration tests                                                 | `android-run.test.ts` ×4 (build success; generic build-failure crash status; adb/build-tools-missing; the WS-6 Gradle-failure-banner detection test), `ios-run.test.ts` ×2 (simulator build success; the WS-6 Swift-compiler-error detection test), `react-native-run.test.ts` ×2 (bare React Native build success; prebuilt Expo build success), and one new one added with WS-9 Phase 2 — `ios-run.test.ts`'s physical-device "resolves the signed, device-targeted xcodebuild command" test, which already asserts the correct command (destination, Automatic Signing, Team ID, bundle id) and tolerates either outcome, since actually spawning it hits the same wall. Every one is confirmed, by direct reproduction, to fail with the identical `PTY_SPAWN_FAILED` this sandbox produces for _every_ terminal-spawning test in this codebase (including Flutter's own, which predates this feature) — not a defect specific to any of this work, and not verifiable from inside this sandbox regardless of further effort here.                                                                                            |
