/**
 * Per-project secrets: encrypted values the user stores once per project and AI Harness
 * injects as environment variables into the processes it starts for that project.
 * Values are write-only — no API ever returns one.
 */

/** Where a project secret is injected. */
export const SECRET_TARGETS = ['agent', 'run', 'checks', 'terminal'] as const;
export type SecretTarget = (typeof SECRET_TARGETS)[number];

export const SECRET_TARGET_LABELS: Record<SecretTarget, string> = {
  agent: 'AI agents',
  run: 'Run (dev server)',
  checks: 'Install / build / test',
  terminal: 'Terminals',
};

/**
 * New secrets reach the project's own commands but not AI agents: an agent that can read
 * a value can also leak it, so that is an explicit opt-in per secret.
 */
export const DEFAULT_SECRET_TARGETS: readonly SecretTarget[] = ['run', 'checks', 'terminal'];

export const SECRET_KEY_MAX = 128;
export const SECRET_VALUE_MAX = 32 * 1024;
export const SECRET_DESCRIPTION_MAX = 300;
export const SECRETS_PER_PROJECT_MAX = 200;

const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Variables AI Harness, the shell or the engines rely on. A project secret may not override
 * them: doing so would break runs or hijack the process (PATH, NODE_OPTIONS, LD_PRELOAD…).
 */
const RESERVED_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SHELL',
  'COMSPEC',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TERM',
  'COLORTERM',
  'PWD',
  'USER',
  'USERNAME',
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'BROWSER',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  // Engine credentials are managed per engine under Settings → Engines.
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CODEX_HOME',
]);
const RESERVED_PREFIXES = ['AI_HARNESS_', 'GIT_', 'NPM_CONFIG_'];

/** Why `key` can't be used as a project secret name, or null when it can. */
export function secretKeyProblem(key: string): string | null {
  if (!key) return 'Name is required';
  if (key.length > SECRET_KEY_MAX) return `Name must be at most ${SECRET_KEY_MAX} characters`;
  if (!ENV_KEY.test(key))
    return 'Use an environment variable name: capital letters, digits and _ (not starting with a digit)';
  if (RESERVED_KEYS.has(key) || RESERVED_PREFIXES.some((p) => key.startsWith(p)))
    return `${key} is reserved by AI Harness and can't be set as a project secret`;
  return null;
}

/** A project secret as the API shows it — never with its value. */
export interface ProjectSecretDto {
  key: string;
  description: string | null;
  targets: SecretTarget[];
  createdAt: number;
  updatedAt: number;
}

/** Create or update. `value` is required when creating; omit it to keep the stored value. */
export interface UpsertProjectSecretInput {
  value?: string;
  description?: string | null;
  targets?: SecretTarget[];
}

export interface ImportProjectSecretsInput {
  /** Contents of a `.env` file. */
  dotenv: string;
  targets?: SecretTarget[];
}

export interface ImportProjectSecretsResult {
  imported: string[];
  skipped: { key: string; reason: string }[];
}
