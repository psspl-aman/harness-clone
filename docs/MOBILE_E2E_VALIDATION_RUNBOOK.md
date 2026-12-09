# Mobile & Web Parity — Two-Track E2E Validation Runbook

This runbook defines the live real-LLM and device/simulator acceptance validation process for mobile and web parity in AI Harness.

> [!IMPORTANT]
> **CI Policy:** Live LLM workflows and real device/emulator/simulator runs MUST NOT be added to CI. Use deterministic mocked Vitest suites in CI (`pnpm --filter @ai-harness/daemon test`) and run these two live tracks manually during release/acceptance verification.

---

## 1. Prerequisites & Safety Guardrails

1. Build and start the local daemon (`apps/daemon`) and Next.js web UI (`apps/web`) on macOS (for iOS/Xcode tracks) or Linux/Windows (for Android/Flutter tracks).
2. Configure at least one working real LLM engine (e.g., Claude Code or Codex CLI) and confirm its health status in **Agents**.
3. Prepare any host SDKs relevant to the track under test:
   - **Flutter**: `flutter` SDK on `PATH`, plus Android SDK or iOS Simulator.
   - **Android / RN Android**: Android SDK (`adb`, `emulator`, JDK), plus at least one created AVD (`emulator -list-avds`).
   - **iOS / RN iOS**: macOS with full Xcode installed (`xcodebuild`, `xcrun simctl`), CocoaPods (`pod`), and at least one available iOS Simulator.
4. Confirm secret hygiene before starting: never commit real `.env` files, `.keystore` / `.jks` release keys, `.p8`, `.mobileprovision`, `key.properties`, or `*firebase-adminsdk*.json` files into any test repository.

---

## 2. Track A — Existing Mobile Repo Feature Delivery

**Goal:** Validate end-to-end orchestration, independent verification reporting, redaction, and device preview/run on an existing mobile codebase.

### Procedure

1. Attach an existing mobile repository (Flutter, Android Gradle, React Native Bare, Expo Prebuilt, or iOS Xcode).
2. Inspect **Overview** after onboarding finishes and verify:
   - `onboardingReport.mobileProjects` identifies the correct framework, `projectType`, and target platforms.
   - Only valid host-usable commands are populated (e.g., `./gradlew` only if checked in; no fabricated native commands for managed Expo).
3. Create a feature requirement spanning UI/logic + unit tests and run the full shared pipeline (**Plan -> Develop -> Review -> Test -> Document -> Merge**).
4. Inspect **Review & tests** and the **Task Report** (`GET /api/tasks/:id/report`):
   - **Item 4 (`checkResults`)**: Independent Harness checks (`install`, `build`, `test`) render separately from the **Tester-Agent Self-Report** (`buildPassed`, counts, summary). Any unconfigured/skipped check explicitly shows `NOT EXECUTED` with its reason and never appears as a verified full pass.
   - **Item 10 (3-Way Separation & Redaction)**: Report contains:
     1. `## Verification Status (System-Verified)`
     2. `## System-Detected Prerequisites (Harness-Observed)` (filenames only for withheld files; no secret contents)
     3. `## Suggested Manual Follow-Ups (Documenter-Reported — Unverified Advisory)`
   - Inject a test project secret in Settings and verify it is masked (`[REDACTED]` / stripped) in live errors, run logs, persisted reports, and PR bodies if using PR merge strategy.
5. In the Workspace **Device Picker** (**Run** controls):
   - Verify bootable Android AVDs (`emulator -list-avds`) and Shutdown iOS Simulators appear and can be launched/booted (**Item 8**).
   - Start the app on a target emulator/simulator and confirm clean startup and clean **Stop** (**Item 3**, zero spurious errors on deliberate stop).

---

## 3. Track B — New Scratch Mobile App Creation

**Goal:** Validate scratch/rebuild planning, post-task re-onboarding, secret protection, and honest reporting from an empty repository.

### Procedure

1. Create a new **Scratch** (or **Rebuild**) mobile project with explicit `stackPreferences` (e.g., `Flutter`, `React Native Bare`, `Expo`, `Android + Jetpack Compose`, or `SwiftUI iOS`), keeping a second **Web** control scratch project (`Next.js`) alongside it.
2. Generate the initial plan and verify **Item 6**:
   - The mobile project's Planner/Developer prompts include framework-appropriate guidance before Task 1 scaffolds files on disk.
   - The Web scratch project prompt contains zero mobile guidance blocks.
3. Run Task 1 (scaffold + first feature) through to `DONE` and verify **Item 1**:
   - Post-merge re-onboarding runs cleanly when Task 1 lands `package.json`, `pubspec.yaml`, `build.gradle*`, `Podfile`, or `.xcodeproj/project.pbxproj`, using parent-diff `mergeCommit^1` resolution.
   - User-edited commands are preserved (never overwritten by re-onboarding).
   - Run a follow-up non-manifest task on a scratch project whose `build`/`test`/`run` commands legitimately remain unset (e.g., static HTML or minimal script): verify re-onboarding does **not** loop repeatedly on subsequent `DONE` transitions.
4. Create typical credential files in the worktree (`.env`, `.env.example`, `android/key.properties`, `android/key.properties.example`, `android/app/debug.keystore`, `debug.keystore`, `secrets/debug.keystore`, `app-firebase-adminsdk-dev.json`) and commit via task execution (**Item 2**):
   - Allowed: `.env.example`, `android/key.properties.example`, `app/debug.keystore`, `android/app/debug.keystore`, `apps/mobile/android/app/debug.keystore`.
   - Withheld / blocked: `.env`, `android/key.properties`, `debug.keystore`, `sub/app/debug.keystore`, `secrets/debug.keystore`, `release.keystore`, `app-firebase-adminsdk-dev.json`.
   - Withheld filenames appear under **System-Detected Prerequisites (Harness-Observed)** in the Task Report, never their contents (**Item 10**).
5. Verify **Item 4** honesty: if `build` or `test` was not configured on the scratch repo, **Review & tests** displays a warning state (`Tester self-reported pass (independent checks not executed)` or `Partially verified`), never a green full-verification badge.

---

## 4. Mandatory Live Acceptance Gate — RN Bare & Expo Prebuilt iOS Simulator (Item 7)

> [!WARNING]
> Mocked `xcodebuild` and `xcrun simctl` Vitest suites verify command construction, CocoaPods workspace preflight, and lifecycle guards, **not** real Apple toolchain compilation. Real macOS + Xcode acceptance is mandatory before signing off Item 7.

Execute manually on macOS with Xcode + CocoaPods + iOS Simulator installed for **both** a Bare React Native app and a Prebuilt Expo app (`npx expo prebuild --platform ios`):

1. **CocoaPods preflight**: Before running `pod install` (remove `Pods/Manifest.lock`), attempt Run on an iOS Simulator and confirm AI Harness returns an actionable `pod install` error rather than failing obscurely in `xcodebuild`.
2. **Workspace resolution**: After `pod install`, confirm **Run** discovers the app scheme and `Debug` configuration via the sibling `.xcodeproj` while building `-workspace <App>.xcworkspace`.
3. **Metro + Simulator launch**:
   - Confirm Metro starts in the RN/Expo project root (not `ios/`), `expo start` vs `react-native start` matches the framework (`--dev-client` only when `expo-dev-client` is installed), and `adb reverse` is **not** called for iOS Simulators.
   - Confirm real `xcodebuild` compiles cleanly into `DerivedData`, `locateBuiltApp` validates the `.app` directory & bundle ID, `simctl install` & `simctl launch` launch the app on the booted iOS Simulator, and JS loads from Metro on `localhost:8081`.
4. **Physical iOS block**: Confirm picking or submitting a physical iOS device (`ios-physical`) for React Native/Expo is explicitly refused.
5. **Clean Stop**: Click **Stop** and confirm both `xcodebuild`/app state and Metro stop cleanly with `status: 'stopped'`, zero spurious run errors, and port `8081` released.

---

## 5. Converting Validation Failures Into Regressions

Whenever Track A, Track B, or the Item 7 live gate exposes a defect:

1. Reproduce the failure minimally (capturing git state, command line, redacted output, or filesystem layout).
2. Add a deterministic Vitest unit/integration regression test under `apps/daemon/test/` mocking only external binaries/LLM CLIs (never hitting live LLMs or CI hardware).
3. Fix the root cause cleanly without breaking shared orchestration contracts, run `pnpm -r typecheck` and affected Vitest suites, then re-run the affected live step to confirm closure.
