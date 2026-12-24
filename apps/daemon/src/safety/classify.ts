import { isAbsolute, relative, resolve } from 'node:path';
import { isStandardAndroidDebugKeystore } from '../services/git';
import { separateHeredocs, withoutQuotedArrows } from './heredoc';

export type GuardLevel = 'allow' | 'confirm' | 'deny';
export interface GuardVerdict {
  level: GuardLevel;
  reason: string;
  /** Human-readable summary of what the agent wants to do. */
  summary: string;
  /** On `confirm`: fine to run when nobody is asked. Unset means it could do harm. */
  harmless?: boolean;
}

const SECRET_PATH =
  /(^|[\s/'"=])(\.env(\.[^\s/'"=;|&)]+)?|[^\s/'"=;|&)]+\.(pem|key|p12|pfx|keystore|jks|p8|mobileprovision)|(?:key|keystore)\.properties(?:\.[^\s/'"=;|&)]+)?|[^\s/'"=;|&)]*firebase-adminsdk[^\s/'"=;|&)]*\.json|id_(rsa|ed25519|ecdsa|dsa)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?|\.aws\/credentials|\.ssh\/[\w.-]+|secrets?\.(json|ya?ml|toml))(?=$|[\s'";|&)])/i;
const SAFE_PROPERTIES_TEMPLATE =
  /(^|[\s/'"=])(?:key|keystore)\.properties\.(example|sample|template|dist)(?=$|[\s'";|&)])/gi;
const SAFE_ENV_TEMPLATE =
  /(^|[\s/'"=])\.env\.(example|sample|template|dist)(?:\.bak)?(?=$|[\s'";|&)])/gi;

const within = (root: string, p: string) => {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const r = relative(root, abs);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};
// %USERPROFILE% on Windows, $HOME on POSIX.
const homeDir = () => process.env.HOME || process.env.USERPROFILE || '/home';
const expandHome = (p: string) => p.replace(/^~(?=$|[\\/])/, homeDir());

const allow = (summary: string): GuardVerdict => ({ level: 'allow', reason: '', summary });

function mentionsSecretFile(text: string, root = ''): boolean {
  const cleaned = text
    .replace(/\\/g, '/')
    .replace(SAFE_PROPERTIES_TEMPLATE, '$1')
    .replace(SAFE_ENV_TEMPLATE, '$1')
    .replace(
      /(^|[\s'"=])([^\s'";|&=]*debug\.keystore)(?=$|[\s'";|&)])/gi,
      (full, prefix: string, token: string) => {
        const stripped = token.replace(/^(?:\.\/)+/, '');
        if (root) {
          const expanded = expandHome(stripped);
          if (!within(root, expanded)) return full;
          const abs = isAbsolute(expanded) ? expanded : resolve(root, expanded);
          const rel = relative(resolve(root), abs).replace(/\\/g, '/');
          return isStandardAndroidDebugKeystore(rel) ? prefix : full;
        }
        if (isAbsolute(stripped) || stripped.startsWith('../') || stripped.includes('/../'))
          return full;
        return isStandardAndroidDebugKeystore(stripped) ? prefix : full;
      },
    );
  return SECRET_PATH.test(cleaned);
}

/** Classify a shell command an agent wants to run inside `root`. */
export function classifyCommand(command: string, root: string): GuardVerdict {
  let cmd = command.trim();
  const summary = cmd.length > 300 ? `${cmd.slice(0, 300)}…` : cmd;
  const deny = (reason: string): GuardVerdict => ({ level: 'deny', reason, summary });
  const confirm = (reason: string): GuardVerdict => ({ level: 'confirm', reason, summary });

  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(cmd)) return deny('Fork bomb');
  if (/\bmkfs(\.\w+)?\b|\bdd\b[^\n]*\bof=\/dev\/(sd|nvme|disk|hd)/.test(cmd))
    return deny('Writes to a disk device');
  if (/\bformat\s+[A-Za-z]:|\bFormat-Volume\b/i.test(cmd)) return deny('Formats a disk');
  // adb's own "reboot" reboots a phone/emulator, not this machine — classified before the
  // generic rule below (which would otherwise deny it as if it shut down the host) so it
  // gets its own, less severe verdict instead.
  if (/\badb\b(?:\s+-s\s+\S+)?\s+reboot\s+(?:bootloader|recovery|edl|fastboot)\b/.test(cmd))
    return confirm(
      'Reboots the device into bootloader/recovery — may need physical access to recover',
    );
  if (/\badb\b(?:\s+-s\s+\S+)?\s+(?:reboot\b|shell\s+["']?reboot\b)/.test(cmd))
    return confirm('Reboots the device');
  // Same reasoning as adb above — `devicectl device reboot` reboots a physical iPhone/iPad,
  // not this machine.
  if (/\bxcrun\s+devicectl\s+device\s+reboot\b/.test(cmd))
    return confirm('Reboots a physical iOS device');
  if (/\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i.test(cmd))
    return deny('Shuts down the machine');

  // rm -r / -f with dangerous targets.
  for (const m of cmd.matchAll(/\brm\s+((?:-[a-zA-Z]+\s+|--[a-z-]+\s+)*)([^;&|\n]+)/g)) {
    const flags = m[1] ?? '';
    const recursive = /-[a-zA-Z]*[rR]|--recursive/.test(flags);
    const targets = (m[2] ?? '')
      .trim()
      .split(/\s+/)
      .filter((t) => t && !t.startsWith('-'));
    for (const t of targets) {
      const p = expandHome(t.replace(/^["']|["']$/g, ''));
      if (
        recursive &&
        (p === '/' ||
          p === '/*' ||
          p === '~' ||
          p === homeDir() ||
          /^\$\{?HOME\}?\/?\*?$/.test(t) ||
          /^[A-Za-z]:[\\/]?\*?$/.test(p) ||
          p === '..' ||
          p.startsWith('../') ||
          p === '.' ||
          p === './' ||
          p === '*')
      )
        return p === '.' || p === './' || p === '*'
          ? confirm('Deletes everything in the project folder')
          : deny('Recursive delete outside the project');
      if (isAbsolute(p) && !within(root, p))
        return recursive
          ? deny('Recursive delete outside the project')
          : confirm('Deletes a file outside the project');
      if (p.startsWith('..') && !within(root, p))
        return confirm('Deletes a file outside the project');
    }
  }

  // Everything blocked outright was checked against the full text above. The rules below skip
  // source code the agent is only writing to a file (see heredoc.ts).
  const text = separateHeredocs(cmd);
  // `event.key === 'Enter'` is code, not a private key file.
  cmd = text.command.replace(/\.key(?=\s*[!=]==?)/g, '');

  if (/\bsudo\b|\bdoas\b/.test(cmd)) return confirm('Runs a command as administrator');
  if (/\bgit\s+push\b/.test(cmd))
    return confirm(
      /\s(-f|--force|--force-with-lease)\b|\s\+\S/.test(cmd)
        ? 'Force-pushes to a remote'
        : 'Pushes to a remote (AI Harness merges for you)',
    );
  if (
    /\bgit\s+(-C\s+\S+\s+)?(checkout|switch)\s+(main|master)\b(?!\s+--\s)|\bgit\s+branch\s+-[dD]\s+(main|master)\b/.test(
      cmd,
    )
  )
    return confirm('Touches the main branch from a task worktree');
  if (/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(cmd))
    return confirm('Pipes a download into a shell');
  if (/\bchmod\s+(-R\s+)?[0-7]*7{2,}\s+\//.test(cmd) || /\bchown\s+-R\s+\S+\s+\//.test(cmd))
    return confirm('Changes permissions outside the project');
  if (
    /(^|[;&|(]\s*)(printenv|env)\s*($|[|;&>)])/.test(cmd) ||
    /\bcat\s+\/proc\/\d+\/environ/.test(cmd)
  )
    return confirm('Prints environment variables (may contain secrets)');
  if (mentionsSecretFile(cmd, root))
    return confirm('Reads or writes a file that may contain secrets');

  // Writes via redirection / tee / cp / mv to absolute paths outside the project.
  // `=>` is an arrow function, not a redirection.
  for (const m of withoutQuotedArrows(text.shellOnly).matchAll(
    /(?:(?<!\s=)>>?|\btee\s+(?:-a\s+)?)\s*(["']?)(\/[^\s"';|&]+)\1/g,
  )) {
    const p = m[2]!;
    if (!within(root, p) && !/^\/dev\/(null|stdout|stderr|tty)$/.test(p) && !p.startsWith('/tmp/'))
      return confirm(`Writes outside the project (${p})`);
  }
  for (const m of cmd.matchAll(
    /\b(?:cp|mv|install|ln)\s+(?:-\S+\s+)*\S+\s+(["']?)(\/[^\s"';|&]+)\1/g,
  )) {
    const p = m[2]!;
    if (!within(root, p) && !p.startsWith('/tmp/'))
      return confirm(`Writes outside the project (${p})`);
  }
  // Last, so that a command which also does something harmful was already caught above.
  // Installing and running the app is ordinary work; removing apps, data or trust is not.
  const onDevice = (reason: string): GuardVerdict => ({
    ...confirm(reason),
    harmless:
      !/\b(?:uninstall\w*|clear|erase|disable[\w-]*|enable[\w-]*|grant|revoke|kill-all|pair|unpair)\b/i.test(
        cmd,
      ),
  });
  // Mobile device operations (adb, Gradle, xcrun simctl, Flutter, React Native/Expo native
  // execution). Read-only inspection (adb devices/logcat, flutter devices/doctor,
  // xcrun simctl list, gradlew tasks, xcodebuild -list/-showBuildSettings) and ordinary
  // build/test runs are deliberately left to the default `allow` below, same as any other
  // build/test command — only operations that change state on a real or virtual device ask
  // first. `adb -s <serial>` targets a specific device; matched either way.
  if (/\badb\b(?:\s+-s\s+\S+)?\s+(?:install(?:-multiple|-multi-package)?|uninstall)\b/.test(cmd))
    return onDevice('Installs or uninstalls an app on a device');
  // An optional quote (`["']?`) after `shell\s+` covers `adb shell "pm uninstall …"` /
  // `adb shell 'am start …'` — passing the whole remote command as one quoted argument,
  // which `\s+pm\b` etc. alone would miss (the quote sits between "shell" and the verb).
  if (
    /\badb\b(?:\s+-s\s+\S+)?\s+shell\s+["']?pm\s+(?:install|uninstall|clear|enable[\w-]*|disable[\w-]*|grant|revoke)\b/.test(
      cmd,
    )
  )
    return onDevice("Changes an app's install state, data or permissions on a device");
  if (
    /\badb\b(?:\s+-s\s+\S+)?\s+shell\s+["']?(?:am\s+(?:start|start-activity|startservice|startforegroundservice|stopservice|broadcast|force-stop|kill-all|kill)|monkey)\b/.test(
      cmd,
    )
  )
    return onDevice('Starts, stops or sends a broadcast/intent to an app on a device');
  if (/\badb\b(?:\s+-s\s+\S+)?\s+shell\s+["']?input\b/.test(cmd))
    return onDevice('Sends simulated taps, text or key presses to a device');
  // (adb reboot is classified earlier, above — before the generic host-shutdown deny rule.)
  if (/\b(?:\.\/)?gradlew(?:\.bat)?\b[^\n;&|]{0,500}\b(?:install\w*|uninstall\w*)\b/.test(cmd))
    return onDevice('Installs or uninstalls the app on a connected device or emulator');
  if (/\bxcrun\s+simctl\s+(?:install|uninstall|launch|terminate)\b/.test(cmd))
    return onDevice('Installs, launches or removes an app on a simulator');
  if (/\bxcrun\s+simctl\s+erase\b/.test(cmd))
    return onDevice("Erases a simulator's content and settings");
  // `xcrun devicectl device …` — the physical-device counterpart of simctl above. `list`/`info`
  // (read-only discovery/diagnostics) are left to the default `allow`; only subcommands that
  // change state on a real, physical iPhone/iPad ask first.
  if (/\bxcrun\s+devicectl\s+device\s+(?:install|uninstall)\b/.test(cmd))
    return onDevice('Installs or uninstalls an app on a physical iOS device');
  if (/\bxcrun\s+devicectl\s+device\s+process\s+(?:launch|terminate|signal)\b/.test(cmd))
    return onDevice('Launches, terminates or signals a process on a physical iOS device');
  // (devicectl reboot is classified earlier, above — before the generic host-shutdown deny rule.)
  if (/\bxcrun\s+devicectl\s+manage\s+(?:unpair|pair)\b/.test(cmd))
    return onDevice('Changes pairing/trust with a physical iOS device');
  if (
    /\breact-native\s+run-(?:android|ios)\b/.test(cmd) ||
    /\bexpo\s+run:(?:android|ios)\b/.test(cmd)
  )
    return onDevice('Builds and installs the app on a device or simulator');
  {
    // `fvm flutter run|install …`, optionally with `-d`/`--device-id <id>` anywhere after
    // it (same flag form run-service.ts's own withDevice() rewrites). `install` always
    // targets a device; `run` only does when a non-web device is named explicitly — a bare
    // `flutter run` can't be classified without knowing which device it would auto-select.
    const fm = /\b(?:fvm\s+)?flutter\s+(run|install)\b/.exec(cmd);
    if (fm) {
      if (fm[1] === 'install') return onDevice('Installs the app on a device or emulator');
      const segment = cmd.slice(fm.index).split(/[;&|]/)[0]!;
      const dm = /(?:-d|--device-id)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(segment);
      const device = dm?.[1] ?? dm?.[2] ?? dm?.[3] ?? null;
      if (device && !/^(?:web-server|chrome|web|edge)$/i.test(device))
        return onDevice('Builds and runs the app on a device or emulator');
    }
  }

  return allow(summary);
}

/** Classify any tool call (Claude Code tool names; others are passed through). */
export function classifyTool(
  tool: string,
  input: Record<string, unknown>,
  root: string,
): GuardVerdict {
  const path = String(input.file_path ?? input.path ?? input.notebook_path ?? '');
  switch (tool) {
    case 'Bash':
      return classifyCommand(String(input.command ?? ''), root);
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const summary = `${tool} ${path}`;
      if (path && !within(root, expandHome(path)))
        return { level: 'deny', reason: 'Agents may only write inside the project', summary };
      if (mentionsSecretFile(` ${path}`, root))
        return { level: 'confirm', reason: 'Writes a file that may contain secrets', summary };
      return allow(summary);
    }
    case 'Read':
    case 'Grep':
    case 'Glob': {
      const summary = `${tool} ${path || String(input.pattern ?? '')}`;
      if (path && mentionsSecretFile(` ${path}`, root))
        return { level: 'confirm', reason: 'Reads a file that may contain secrets', summary };
      if (
        path &&
        !within(root, expandHome(path)) &&
        /^(~|\/(root|home\/[^/]+\/\.(ssh|aws|gnupg|config)))/.test(path)
      )
        return { level: 'confirm', reason: 'Reads private files outside the project', summary };
      return allow(summary);
    }
    default:
      return allow(tool);
  }
}
