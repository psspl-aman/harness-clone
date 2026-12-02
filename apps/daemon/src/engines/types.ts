import type {
  AgentEvent,
  AgentRunInputDto,
  AgentRunResultDto,
  AuthStatus,
  EngineCapabilities,
  EngineError,
  UsageDelta,
} from '@ai-harness/shared';

export interface AgentRunInput extends AgentRunInputDto {
  signal?: AbortSignal;
  /** Who is running (shown when a tool call needs your approval). */
  context?: { projectId?: string | null; taskId?: string | null; role?: string | null };
  /**
   * Extra environment for the engine process (the project's secrets, set by the registry).
   * Variables the adapter itself sets (API keys, guard hooks) take precedence.
   */
  env?: Record<string, string>;
  /** Pre-tool-use safety hook, for engines that support one (set by the registry). */
  guard?: {
    hookCommand: string;
    env: Record<string, string>;
    /** AI Harness's own MCP server for this run (project memory, task, errors). */
    mcp?: { url: string; headers: Record<string, string> };
  };
}

/** Issues a per-run safety guard; `revoke` is called when the run ends. */
export type GuardProvider = (ctx: {
  engineId: string;
  root: string;
  projectId?: string | null;
  taskId?: string | null;
  role?: string | null;
}) => { config: NonNullable<AgentRunInput['guard']>; revoke: () => void } | null;
export type AgentRunResult = AgentRunResultDto;

export interface DetectResult {
  installed: boolean;
  version?: string;
  path?: string;
}

export interface AuthStatusResult {
  status: AuthStatus;
  accountLabel?: string | null;
  detail?: string | null;
  resetAt?: number | null;
  /** Some CLIs list models as part of the auth probe. */
  models?: { id: string; label: string }[];
}

/** A login flow is a CLI command AI Harness runs in an embedded terminal. */
export interface LoginFlow {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Shown above the terminal. */
  hint: string;
}

/** Per-engine runtime context supplied by the registry. */
export interface AdapterEnv {
  /** User-configured binary path, if any. */
  binaryOverride(): string | null;
  /** API key stored in AI Harness's secret store, if any. */
  apiKey(): string | null;
  /** Extra directories searched for binaries (tests). */
  extraPath?: string[];
}

export interface AgentEngineAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly installGuideUrl: string | null;
  readonly installCommand: string | null;
  readonly capabilities: EngineCapabilities;
  /** Runs AI Harness's pre-tool-use safety hook (`input.guard`). */
  readonly supportsGuard?: boolean;
  /** Static model suggestions; `getAuthStatus` may return a live list. */
  readonly staticModels: { id: string; label: string }[];

  detectInstalled(): Promise<DetectResult>;
  getAuthStatus(): Promise<AuthStatusResult>;
  startLogin(): Promise<LoginFlow>;
  logout(): Promise<void>;
  run(input: AgentRunInput, onEvent: (e: AgentEvent) => void): Promise<AgentRunResult>;
  parseUsage(event: AgentEvent): UsageDelta | null;
  classifyError(output: string): EngineError;
}
