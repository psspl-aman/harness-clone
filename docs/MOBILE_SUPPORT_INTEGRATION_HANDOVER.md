# Mobile Application Support — Final Integration Handover

**Feature:** #100889 — Enhancement of Harness for Mobile App Support  
**Branch:** `feature/mobile-app-support`  
**Latest pushed commit:** `a9ffcee952ab84490a5e376e0988dc51d0bb3a4f` (`Add mobile application support: Flutter, Android, iOS (simulator + physical), React Native/Expo`)  
**Current state:** Committed baseline (`a9ffcee9`) plus uncommitted pre-existing implementation changes from Milestones 4–7.1 (12 modified tracked files, 2 new mobile code/test files), 2 pre-existing protected untracked artifacts, and this newly created integration handover document.  
**Target integration branch:** `dev`

---

## 1. Feature Overview & Supported Frameworks

This feature extends AI Harness to detect, advise on, build, install, launch, and manage mobile applications through the existing `RunService`, `TerminalService`, onboarding, and workspace UI architecture—without breaking non-mobile web/API workflows or introducing unnecessary DTO/UI abstractions.

| Framework / Workflow           | Status on `feature/mobile-app-support`            | Execution Model                                                                                                             |
| ------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Native Android**             | Supported                                         | One-shot Gradle wrapper build (`assembleDebug`) → `aapt`/`aapt2` manifest read → `adb install -r` + `am start`              |
| **Native iOS Simulator**       | Supported (macOS)                                 | One-shot `xcodebuild` (`-derivedDataPath`) → `simctl` boot/install/launch + view-only mirroring                             |
| **Native iOS Physical Device** | Implemented & unit-tested; **blocked on signing** | `xcodebuild` (`iphoneos`, automatic signing) → `devicectl` preflight/install/launch                                         |
| **Flutter**                    | Supported                                         | Persistent `flutter run -d <id>` PTY, ready-pattern detection, hot reload/restart (`r`/`R`)                                 |
| **React Native (Bare)**        | Supported (Android only)                          | Dual-service: Gradle build (`app`) + Metro bundler (`metro` on `:8081`) + `adb reverse`                                     |
| **Expo Managed**               | Detected; native device build refused             | Actionable error guiding user to `npx expo prebuild` or EAS Build                                                           |
| **Expo Prebuilt**              | Supported (Android only)                          | Dual-service: Gradle build (`app`) + `npx expo start --localhost --port 8081` (`--dev-client` if installed) + `adb reverse` |
| **Non-mobile (Web / API)**     | Unchanged                                         | Standard single/multi-server `RunService` lifecycle with port checks & URL detection                                        |

---

## 2. Architecture & Major Components

Mobile execution plugs into `RunService` (`apps/daemon/src/services/run-service.ts`) via the `RunnerStrategy` interface (`apps/daemon/src/services/mobile/runner-strategy.ts`), registered in priority order:

`STRATEGIES = [FLUTTER_STRATEGY, ANDROID_STRATEGY, REACT_NATIVE_STRATEGY, IOS_STRATEGY]`

| Layer                           | Key Files                                                                                                                                                                                                     | Responsibility                                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Runner strategy & Metro**     | `apps/daemon/src/services/mobile/runner-strategy.ts`, `metro.ts`                                                                                                                                              | Two strategy shapes (single-command retargeting vs. build → `afterBuild()` → `afterStop()`), `ExtraServiceDef`, Metro `/status` probe (`waitForMetroReady`) |
| **Framework runners**           | `apps/daemon/src/services/mobile/android.ts`, `android-runner.ts`, `ios.ts`, `ios-runner.ts`, `flutter.ts`, `react-native.ts`, `react-native-runner.ts`                                                       | Module/target resolution, wrapper/scheme discovery, APK/app inspection, `adb`/`simctl`/`devicectl` install & launch, `adbReverse` / `adbReverseRemove`      |
| **Runtime & events**            | `apps/daemon/src/services/run-service.ts`, `apps/daemon/src/events/bus.ts`                                                                                                                                    | Service lifecycle (`start`, `stop`, `restart`, `reload`, `forget`), `terminalExited`, `stopping` & stale-run guards, `deviceOwners` cleanup map             |
| **Onboarding & host probes**    | `apps/daemon/src/services/onboarding/analyzer.ts`, `command-advisor.ts`, `apps/daemon/src/services/mobile/prompt-context.ts`, `apps/daemon/src/lib/host-capabilities.ts`                                      | Mobile project detection, framework-aware command guidance, Planner/Orchestrator prompt injection, host tool probing                                        |
| **Device API, errors & safety** | `apps/daemon/src/routes/mobile.ts`, `apps/daemon/src/services/mobile/mobile-service.ts`, `apps/daemon/src/services/errors/matchers.ts`, `apps/daemon/src/safety/classify.ts`                                  | Device listing & screen capture routes, `xcode`/`gradle`/`flutter`/`metro`/`expo` error matchers, agent tool safety rules                                   |
| **Shared contracts**            | `packages/shared/src/mobile.ts`, `packages/shared/src/runtime.ts`                                                                                                                                             | Device/capability/mobile-project DTOs; `ProjectRunDto` / `ServiceRunDto` kept unchanged                                                                     |
| **Web UI**                      | `apps/web/src/components/workspace/device-picker.tsx`, `device-store.ts`, `run-controls.tsx`, `preview-tab.tsx`, `android-screen.tsx`, `ios-screen.tsx`, `apps/web/src/components/projects/commands-card.tsx` | Unified `DevicePicker`, persisted per-project device selection, `Run`/`Stop`/`Restart`/`ServicesMenu`, device preview & `HostCapabilitiesPanel`             |

---

## 3. Project Detection & CommandAdvisor Enhancements

- **Project detection (`analyzer.ts`):** Detects Xcode workspaces/projects (`.xcworkspace`/`.xcodeproj`), Swift Packages (`Package.swift`), Android Gradle projects/modules, Flutter (`pubspec.yaml`), React Native, and Expo projects, populating `onboardingReport.mobileProjects` with `path`, `framework`, `projectType`, `targetPlatforms`, and `targetPlatformsVerified`.
- **CommandAdvisor (`command-advisor.ts`):** Builds framework-specific setup/build recommendations using live filesystem checks (`detectGradlewCommand` for `./gradlew` vs. `gradlew.bat` with no bare `gradle` fallback, `detectNativeFolders` for `ios`/`android`, and Swift product inspection) so advice stays accurate even after `expo prebuild`. Non-mobile projects retain their original prompts unchanged.
- **Prompt context (`prompt-context.ts`):** `mobileGuidanceBlock(mobileProjects)` injects mobile context into Planner (`planner/prompt.ts`) and Orchestrator (`orchestrator/prompts.ts`) while producing zero diff for non-mobile projects.

---

## 4. Build, Install, Launch, Device Selection & Lifecycle Behavior

- **Device selection:** `GET /api/mobile/devices` (Flutter), `GET /api/mobile/android/devices` (`adb devices -l`), `GET /api/mobile/ios/simulators` (`simctl`), and `GET /api/mobile/ios/physical-devices` (`devicectl`) feed `DevicePicker` via a single normalized `DeviceList` shape keyed by `deviceCapabilityFor(project)`. On the backend, `ios-runner.ts` (`resolveIosTarget`) always re-verifies `device.id` against live simulator/physical lists rather than trusting client-supplied `device.kind`.
- **Two execution lifecycles:**
  - **Persistent CLI (`FLUTTER_STRATEGY`):** Rewrites `flutter run` with `-d <id>`, waits for `readyPattern`, and supports hot reload (`r`) / hot restart (`R`).
  - **One-shot native build + `afterBuild()` (`ANDROID_STRATEGY`, `IOS_STRATEGY`, `REACT_NATIVE_STRATEGY`):** Runs the build in a visible PTY terminal; on exit code `0`, awaits any `serviceReady` promises (Metro), runs `afterBuild()` (install + launch), and leaves `app` at `status: 'running'` with `exitCode: 0` (**Observation 1**: indicates the app is running on the target device, not that the local build terminal is still alive).
- **Stop / Run / Failure lifecycle (Milestones 7 & 7.1):**
  - `ServiceState.terminalExited` (internal to `RunService`, stripped before DTO emission) is set in `onExit()`.
  - `RunService.stop()` directly patches services with `terminalExited === true` to `'stopped'` instead of waiting out `terminate()`'s 5-second timeout, transitioning `ProjectRunDto.status` to `'stopped'` so the UI `Run` button reappears and subsequent `start()` calls succeed.
  - `RunService.stopSiblings()` also checks `sib.terminalExited` so if Gradle exits `0` before Metro fails readiness, `app` transitions to `'stopped'` (with Metro's failure reason) instead of remaining permanently stuck at `'starting'`.
  - `s.stopping` and stale-run (`this.runs.get(run.projectId) !== run`) guards in `launch()` (`waitUntilReady()` handlers) and `onExit()` (`Promise.all(pending)` and `afterBuild()` `.then`/`.catch`) prevent a deliberate Stop or delayed `afterBuild()` completion from overwriting `'stopped'` or corrupting a newer Run #2 for the same project.

---

## 5. Metro Integration & ADB Reverse Cleanup

- **Dual-service orchestration:** For bare React Native and prebuilt Expo on Android, `REACT_NATIVE_STRATEGY.buildCommandForDevice()` returns an `ExtraServiceDef` named `metro` on port `8081`:
  - Bare React Native: `npx react-native start --port 8081`
  - Prebuilt Expo: `npx expo start --localhost --port 8081` (appending `--dev-client` only when `hasExpoDevClient()` finds `expo-dev-client` in `package.json`).
  - Managed Expo (no `android/` folder) is refused with an actionable `expo prebuild` / EAS Build error before Metro is ever spawned.
- **Readiness gate (`metro.ts`):** `waitForMetroReady()` polls `GET http://127.0.0.1:8081/status` for the exact `packager-status:running` body before `afterBuild()` runs, rejecting unrecognized servers on port `8081` and aborting cleanly on `AbortSignal`.
- **ADB reverse setup & cleanup:**
  - `afterBuild()` calls `adbReverse(device.id, 8081, 8081)` before `installAndLaunch()`.
  - `REACT_NATIVE_STRATEGY.afterStop()` calls `adbReverseRemove(device.id, 8081)` (`adb -s <id> reverse --remove tcp:8081`, best-effort, never `--remove-all`).
  - `RunService.cleanupDeviceReverse()` is invoked from both `stop()` and `forget()` (project archive/delete), guarded by:
    - `run.reverseCleanupAttempted` (idempotent across repeated `/run/stop` or stop+archive calls), and
    - `this.deviceOwners.get(run.device.id) === run` (prevents an abandoned/stale project run from removing a newer project's active mapping on a reused device).

---

## 6. Completed Milestones & Validation Evidence

### Milestone Summary (Historical vs. Latest Acceptance)

| Milestone     | Scope                                                                     | Status & Evidence                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1**        | Mobile project detection (Xcode, SwiftPM, Android, Flutter, RN, Expo)     | Complete. Historical: 39 tests passed. Latest M8: `analyzer.test.ts` **41/41 passed**.                                                                                                                                                              |
| **M2**        | Framework-aware `CommandAdvisor`                                          | Complete. Historical & Latest M8: `command-advisor.test.ts` **55/55 passed**, `mobile-prompt-context.test.ts` **8/8 passed**.                                                                                                                       |
| **M3**        | Core mobile runners, host capabilities, EventBus, RN Metro foundation     | Complete. Validated on physical Android (M34, F42), Flutter Android (M34), iPhone 16 Simulator; physical iOS blocked.                                                                                                                               |
| **M4**        | Prebuilt Expo + Metro + `--dev-client`                                    | Complete. Prebuilt Expo validated on physical Samsung Galaxy F42 5G (`AI Harness Expo Prebuild Validation`); managed Expo detection, generic Expo server startup, and refusal of local native execution (no `android/` folder) verified separately. |
| **M5**        | ADB reverse lifecycle cleanup, idempotency, shared-device ownership       | Complete. Regression tests for repeated Stop, stop+archive, and shared-device ownership passing.                                                                                                                                                    |
| **M6**        | Initial browser UI validation                                             | Complete (isolated ports `4517`/`4518`). Exposed the native `app` Stop→Run UI usability bug.                                                                                                                                                        |
| **M7 & M7.1** | `terminalExited` in `stop()`/`stopSiblings()` + stopping/stale-run guards | Complete. Regression tests added for Stop→Run, in-flight `afterBuild()` Stop, stale Run #1 vs. Run #2, and Gradle-before-Metro failure.                                                                                                             |
| **M7.2**      | Headless Playwright browser UI revalidation (with fake SDK/Metro)         | **5/5 workflows passed** on isolated daemon `127.0.0.1:4517` + Next.js UI `localhost:4518` _(browser/UI validation only, not physical-device testing)_.                                                                                             |
| **M8**        | Final acceptance review & targeted regression run                         | Complete. Shared **22/22 passed**; targeted daemon **270/276 passed** (0 product regressions; 6 host-env failures).                                                                                                                                 |

### Latest Automated Test Results (Executed at Milestone 8)

#### Targeted Acceptance Suite (Milestone 8)

Scope: the 4 shared contract/routing/state test files (`packages/shared`) plus 15 targeted mobile and core runtime test files (`apps/daemon`) directly covering mobile detection, CommandAdvisor, runners, Metro, ADB cleanup, non-mobile runtime, EventBus, and terminals.

- **`@ai-harness/shared`:** **22/22 passed** across 4/4 files (`estimate`, `routing`, `task-state`, `contracts`).
- **`@ai-harness/daemon` (15 targeted files, 276 tests):** **270/276 passed** (12 files passed, 3 files failed due to host SDK/Xcode path leakage):
  - Passing (12 files): `analyzer.test.ts` (41/41), `command-advisor.test.ts` (55/55), `mobile-prompt-context.test.ts` (8/8), `host-capabilities.test.ts` (4/4), `mobile.test.ts` (12/12), `ios.test.ts` (37/37), `react-native.test.ts` (11/11), `metro.test.ts` (4/4), `react-native-run.test.ts` (25/25), `runtime.test.ts` (20/20), `bus.test.ts` (8/8), `terminals.test.ts` (4/4).
  - Failing due to host-env test isolation (3 files, 6 tests): `android.test.ts` (22/25 — 3 failed), `android-run.test.ts` (7/8 — 1 failed), `ios-run.test.ts` (12/14 — 2 failed).

#### Full Daemon Test Suite (Earlier Milestone 8 `pnpm -r test` Run)

Scope: all 46 `@ai-harness/daemon` test files (627 tests total, covering both mobile/runtime suites and all unrelated daemon subsystems such as CLI adapters, planner, orchestrator, git, GitHub, sheets, and safety), executed as part of the full CI-equivalent check rather than the focused mobile acceptance subset.

- **`@ai-harness/daemon` (all 46 files, 627 tests):** **613 passed, 9 failed, 5 skipped (627 total)** (41 files passed, 5 files failed) — consisting of the same 6 host-env mobile test failures (`android.test.ts` ×3, `android-run.test.ts` ×1, `ios-run.test.ts` ×2) plus 3 pre-existing macOS `/var` vs. `/private/var` symlink failures in non-mobile suites (`adapters.test.ts` ×2, `planner.test.ts` ×1).

### Latest Browser UI Validation (Milestone 7.2 — Headless Playwright, Isolated `4517`/`4518`, Fake SDK/Metro)

1. **RN Bare (`Run → Stop → Run`):** **PASS** — `Running` (`2/2 servers`) → `Stopped` (`0/2 servers`, `Run` restored) → second `Run` `Running` (`2/2 servers`); `adb` trace confirmed `reverse` → `install -r` → `am start` → `reverse --remove` for each run.
2. **Expo Prebuilt (`Run → Stop → Run`):** **PASS** — `npx expo start --localhost --port 8081`, `Stop` cleared both `app` and `metro` to `stopped`, second `Run` succeeded.
3. **Expo Managed (browser/UI refusal-path validation on isolated fixture):** **PASS** — Refused with `400` toast instructing `npx expo prebuild` / EAS Build; UI stayed `Stopped` (`services: []`). Validates the browser/UI refusal path with an isolated fixture rather than a real-project build or physical-device execution.
4. **Plain Web:** **PASS** — No device picker rendered; `Run` showed `localhost:4599` preview link; `Stop` restored `Stopped` and `Run`.
5. **RN Metro Failure (Gradle exits `0` before Metro fails readiness):** **PASS** — Settled to `Crashed (exit 0)` with `Run` restored, `app` `stopped` (with Metro error), `metro` `crashed`, and zero `adb` install/launch calls.

---

## 7. Known Limitations

1. **Physical iOS signing & mirroring:** Physical iOS build/install/launch is implemented and unit-tested (`ios.ts` / `ios-runner.ts`), but **blocked by missing Apple Developer Team signing access** (Team `ZUAXG9X8S4`). Screen mirroring and input forwarding for physical iOS devices are also not implemented (`PreviewTab` states this explicitly).
2. **iOS Simulator mirroring:** `IosScreen` (`simctl io screenshot`) is view-only with no input forwarding.
3. **React Native & Expo iOS execution:** Not implemented yet; selecting an iOS simulator or physical device for RN/Expo returns an explicit refusal message (`Only Android is supported so far`).
4. **Managed Expo native builds:** Intentionally refused; requires `npx expo prebuild` or EAS Build.
5. **Fixed Metro port:** React Native/Expo Metro port is fixed at `8081` (one Metro-backed project run at a time).
6. **Non-cancellable `afterBuild()` subprocesses:** Clicking `Stop` while `adb install` / `am start` / `simctl` is already running in `afterBuild()` does not kill that child process via `AbortSignal`; the daemon ignores its late result so UI/run state remains `'stopped'`, though the device-side command can still finish in the background (and a narrow theoretical window exists if `Stop` lands after `afterBuild()` begins but before `adbReverse()` executes).

---

## 8. Test Failures & CI Hygiene Items Deferred to the Common Branch

GitHub Actions CI validation and remediation are explicitly deferred to the common branch (`dev`). Remote query `GET /repos/psspl-aman/harness-clone/actions/runs` returned `total_count: 0` (`.github/workflows/ci.yml` only triggers on `push`/`pull_request` to `dev` or `main`).

Items observed locally and deferred to `dev`:

- **Host-environment test isolation (6 failures):**
  - `apps/daemon/test/android.test.ts` (3 failed) and `apps/daemon/test/android-run.test.ts` (1 failed): Unlike `react-native-run.test.ts`, these suites do not clear `ANDROID_HOME`/`ANDROID_SDK_ROOT` and sandbox `HOME`, allowing host `~/Library/Android/sdk/platform-tools/adb` (and potentially `ubuntu-latest`'s pre-installed Android SDK) to shadow fake `adb`.
  - `apps/daemon/test/ios-run.test.ts` (2 failed on macOS; skipped on Linux/Windows CI via `skipIf(process.platform !== 'darwin')`): PTY login shell resolved `/Applications/Xcode.app/.../xcodebuild` instead of fake `xcodebuild`.
  - Pre-existing macOS-only `/var` vs. `/private/var` symlink failures in `adapters.test.ts` (2) and `planner.test.ts` (1).
- **CI static checks (`pnpm -r typecheck`, `pnpm lint`, `pnpm format:check`):**
  - `pnpm lint`: 1 error in `apps/daemon/test/react-native-run.test.ts:22` (`'until' is assigned a value but never used`).
  - `pnpm format:check`: 12 files flagged — `apps/daemon/test/react-native-run.test.ts`, untracked `docs/MOBILE_SUPPORT_HANDOVER.md`, plus 10 pre-existing unmodified files (`config.ts`, `claude-code.ts`, `project-data-dir.ts`, `safety.ts`, `github.test.ts`, `orchestrator-pr.test.ts`, `quota.test.ts`, `rename-compat.test.ts`, `welcome.html`, `routing.test.ts`).
  - `pnpm -r typecheck`: `@ai-harness/shared` PASS, `@ai-harness/web` PASS, `@ai-harness/daemon` FAIL on 1 pre-existing unmodified error in `apps/daemon/test/tasks.test.ts:311` (`TS2769`).

---

## 9. Physical-Device & Simulator Validation Status

| Target                                           | Validation Status                                                                               | Details                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Native Android (physical)**                    | **Previously validated (M3, 2026-12-02/03)** — **not revalidated after M7**                     | Samsung Galaxy M34 5G (Android 16) via real daemon `/run/start`.                                                                                                                                                                                                                                                                                   |
| **Flutter Android (physical)**                   | **Previously validated (M3, 2026-12-02)** — **not revalidated after M7**                        | Samsung Galaxy M34 5G (Android 16) via real `flutter run -d <device>`.                                                                                                                                                                                                                                                                             |
| **React Native Bare Android + Metro (physical)** | **Previously validated (M3, 2026-12-03)** — **not revalidated after M7**                        | Samsung Galaxy F42 5G (Android 13): real Gradle, Metro bundle, `adb reverse`, launch.                                                                                                                                                                                                                                                              |
| **Expo Prebuilt Android + Metro (physical)**     | **Previously validated (M4)** — **not revalidated after M7**                                    | Samsung Galaxy F42 5G (Android 13): visible `AI Harness Expo Prebuild Validation` screen.                                                                                                                                                                                                                                                          |
| **Expo Managed**                                 | **Refusal path validated (M4, M7.2, M8); physical-device native execution N/A**                 | Detection, generic Expo server startup, and refusal of local native device execution verified in M4, automated tests (`react-native.test.ts`, `react-native-run.test.ts`), and M7.2 browser/UI fixture validation (`400` toast); no physical-device native run because managed Expo has no local `android/`/`ios/` folder without `expo prebuild`. |
| **Native iOS Simulator**                         | **Previously validated (M3)** — **not revalidated after M7**                                    | iPhone 16 Simulator (`xcodebuild` + `simctl` install/launch).                                                                                                                                                                                                                                                                                      |
| **Post-M7 Stop → Run → Run & Metro failure**     | **Validated in tests & browser UI (M7.1/M7.2)** — **not re-run on physical hardware/simulator** | Verified via Vitest (`25/25` in `react-native-run.test.ts`) and headless Playwright (`5/5` workflows with fake SDK/Metro).                                                                                                                                                                                                                         |
| **Native iOS Physical Device**                   | **Blocked / Not validated**                                                                     | Blocked by missing Apple Developer Team signing access (`ZUAXG9X8S4`).                                                                                                                                                                                                                                                                             |

---

## 10. Integration Considerations for the Common Branch (`dev`)

- **Current working tree (before integration):**
  - **Pre-existing implementation inventory (14 files):**
    - 12 modified tracked files: `apps/daemon/src/events/bus.ts`, `apps/daemon/src/services/mobile/android.ts`, `apps/daemon/src/services/mobile/react-native-runner.ts`, `apps/daemon/src/services/mobile/react-native.ts`, `apps/daemon/src/services/mobile/runner-strategy.ts`, `apps/daemon/src/services/run-service.ts`, `apps/daemon/test/android-run.test.ts`, `apps/daemon/test/android.test.ts`, `apps/daemon/test/bus.test.ts`, `apps/daemon/test/react-native-run.test.ts`, `apps/daemon/test/react-native.test.ts`, `apps/daemon/test/terminals.test.ts`.
    - 2 new mobile source/test files: `apps/daemon/src/services/mobile/metro.ts`, `apps/daemon/test/metro.test.ts`.
  - **Pre-existing protected untracked artifacts (2 files):** `milestone-2-latest.diff` (user-owned, **keep untracked / do not commit**) and `docs/MOBILE_SUPPORT_HANDOVER.md` (earlier handover, intentionally left uncommitted).
  - **Additional newly created untracked documentation file (1 file):** `docs/MOBILE_SUPPORT_INTEGRATION_HANDOVER.md` (this integration handover document — decide whether to include in PR or retain as reference).
- **Recommended integration sequence:**
  1. _(Optional)_ User performs a personal physical Android / iOS Simulator spot-check for `Run → Stop → Run` and `adb reverse --remove` after Milestone 7.1.
  2. Commit the scoped mobile changes on `feature/mobile-app-support` (excluding `milestone-2-latest.diff`) and open a PR into `dev` once authorized.
  3. On `dev`, resolve the deferred CI hygiene items (`react-native-run.test.ts` unused `until` + Prettier, `android.test.ts`/`android-run.test.ts` SDK env isolation, pre-existing `tasks.test.ts` & Prettier items) and verify `.github/workflows/ci.yml` on `ubuntu-latest` and `windows-latest`.
