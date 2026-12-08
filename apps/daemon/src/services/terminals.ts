import { hasOpenAssignmentTail, type Redactor } from '../safety/redact';
import { Topics, type TerminalInfo } from '@ai-harness/shared';
import { eq } from 'drizzle-orm';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import * as pty from 'node-pty';
import type { Db } from '../db/client';
import { terminalSessions } from '../db/schema';
import type { EventBus } from '../events/bus';
import { AppError, notFound } from '../http/errors';
import { newId } from '../lib/id';
import { isWindows, ptyCommand } from '../lib/platform';

const SCROLLBACK_BYTES = 256 * 1024;
const FLUSH_MS = 16;
const MAX_EXITED = 20;
/**
 * How much already-redacted trailing output a session holds back before committing it to
 * scrollback/broadcast — large enough to reassemble any short, single-line secret (a token,
 * password or key value) that a pty happened to split across two separate `onData` chunks,
 * small enough that it's invisible for ordinary interactive use (a shell prompt or a line of
 * build output is already bigger than this).
 */
const REDACT_CARRY_BYTES = 512;
/** How long held-back output may sit idle before it's committed anyway — bounds the delay a
 *  slow/interactive session (typing a few characters, then pausing) would otherwise see. */
const REDACT_CARRY_IDLE_MS = 200;
/**
 * Extra time a carry whose tail looks like an in-progress credential assignment (`token=`,
 * `password: "`, …) may be held past the normal idle flush, so a value chunk arriving just
 * over 200ms later (e.g. behind a shell's own control-sequence output) still gets redacted
 * instead of being released as `key=` now and the bare value later, each half innocuous on
 * its own. Still bounded, so a key with no value ever following (process exits mid-assignment,
 * or it wasn't a real assignment at all) doesn't hold output back indefinitely.
 */
const REDACT_DANGLING_MAX_MS = 2000;
const OPEN_PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const CLOSE_PRIVATE_KEY_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;

/**
 * Splits already-redacted text into what's safe to commit now vs. what must still be held
 * back. A private-key block (`-----BEGIN...-----END...-----`) has no size limit, so an
 * unmatched BEGIN marker (more BEGINs seen than ENDs) holds back *everything* from that
 * marker onward, however large, until its END arrives (or the terminal exits and it's forced
 * out regardless). Otherwise, only a small fixed trailing window is held back — enough to
 * reassemble a short value split across a chunk boundary.
 */
function splitRedactedCarry(text: string): { commit: string; carry: string } {
  const opens = [...text.matchAll(OPEN_PRIVATE_KEY_RE)];
  const closes = [...text.matchAll(CLOSE_PRIVATE_KEY_RE)];
  if (opens.length > closes.length) {
    // The first BEGIN with no matching END yet — holding back from there is still correct
    // (if conservative) even in the unusual case of more than one unmatched BEGIN.
    const cut = opens[closes.length]!.index!;
    return { commit: text.slice(0, cut), carry: text.slice(cut) };
  }
  if (text.length <= REDACT_CARRY_BYTES) return { commit: '', carry: text };
  return {
    commit: text.slice(0, text.length - REDACT_CARRY_BYTES),
    carry: text.slice(text.length - REDACT_CARRY_BYTES),
  };
}

/**
 * Kill a PTY process. On Windows a dev server is usually a cmd.exe wrapping an
 * npm/npx `.cmd` shim (→ node → the server); `pty.kill()` kills only cmd.exe,
 * which leaves a blocking "Terminate batch job (Y/N)?" prompt and a spurious
 * exit code 1. `taskkill /t /f` tears down the whole tree with no prompt.
 * No-op shape on POSIX, where `pty.kill()` already signals the process.
 */
function killProc(proc: pty.IPty | null): void {
  if (!proc) return;
  if (isWindows && proc.pid) {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore' });
      return;
    } catch {
      /* best effort — fall back to the PTY's own kill */
    }
  }
  proc.kill();
}

interface Session {
  info: TerminalInfo;
  proc: pty.IPty | null;
  scrollback: string;
  pending: string;
  flushTimer: NodeJS.Timeout | null;
  /** Already-redacted trailing output not yet committed — see `splitRedactedCarry`. */
  redactCarry: string;
  carryTimer: NodeJS.Timeout | null;
  /** When the current carry first started looking like a dangling credential assignment, or
   *  `null` if it doesn't (or there's no carry) — see `REDACT_DANGLING_MAX_MS`. */
  carryDanglingSince: number | null;
  onExit?: (code: number | null) => void;
}

export interface CreateTerminalInput {
  kind: TerminalInfo['kind'];
  title: string;
  cwd: string;
  command: string;
  args: string[];
  /** `args` is a pre-built Windows command line (see `SpawnSpec.verbatim`), not a normal argv
   *  array — pass it to node-pty as one string so it isn't re-escaped. No-op on POSIX. */
  verbatim?: boolean;
  env?: Record<string, string>;
  projectId?: string | null;
  engineId?: string | null;
  cols?: number;
  rows?: number;
  onExit?: (code: number | null) => void;
}

/**
 * PTY-backed terminals (node-pty). Output is batched every 16 ms and pushed
 * over the bus as transient `terminal.output` events on `terminal:<id>`;
 * late subscribers fetch the scrollback instead.
 */
export class TerminalService {
  private readonly sessions = new Map<string, Session>();
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
  ) {}

  create(input: CreateTerminalInput): TerminalInfo {
    if (this.closed) throw new AppError(503, 'SHUTTING_DOWN', 'The daemon is shutting down');
    if (!existsSync(input.cwd) || !statSync(input.cwd).isDirectory()) {
      throw new AppError(400, 'BAD_CWD', `Working directory does not exist: ${input.cwd}`);
    }
    const id = newId('term');
    const info: TerminalInfo = {
      id,
      kind: input.kind,
      title: input.title,
      cwd: input.cwd,
      status: 'running',
      exitCode: null,
      engineId: input.engineId ?? null,
      projectId: input.projectId ?? null,
      createdAt: Date.now(),
    };
    let proc: pty.IPty;
    // On Windows a `.cmd`/`.bat` or extensionless npm shim can't be launched
    // directly (error 193); route it through cmd.exe. No-op on POSIX.
    const spawn = ptyCommand(input.command, input.args);
    // `verbatim`: args is one pre-built command line, not separate argv elements — node-pty's
    // array mode backslash-escapes any quotes already inside it (see `SpawnSpec.verbatim`), so
    // pass it as a string instead to go through node-pty's verbatim command-line mode.
    const ptyArgs = input.verbatim ? spawn.args.join(' ') : spawn.args;
    try {
      proc = pty.spawn(spawn.file, ptyArgs, {
        name: 'xterm-256color',
        cols: input.cols ?? 100,
        rows: input.rows ?? 28,
        cwd: input.cwd,
        env: {
          ...(process.env as Record<string, string>),
          ...input.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      });
    } catch (err) {
      throw new AppError(
        500,
        'PTY_SPAWN_FAILED',
        `Could not start ${input.command}: ${(err as Error).message}`,
      );
    }
    const session: Session = {
      info,
      proc,
      scrollback: '',
      pending: '',
      flushTimer: null,
      redactCarry: '',
      carryTimer: null,
      carryDanglingSince: null,
      onExit: input.onExit,
    };
    this.sessions.set(id, session);
    this.db
      .insert(terminalSessions)
      .values({
        id,
        kind: info.kind,
        title: info.title,
        cwd: info.cwd,
        command: [input.command, ...input.args].join(' '),
        projectId: info.projectId,
        engineId: info.engineId,
        pid: proc.pid,
      })
      .run();

    proc.onData((chunk) => {
      this.ingest(session, chunk);
    });
    proc.onExit(({ exitCode }) => {
      if (this.closed) return; // daemon shutting down: DB may already be closed
      // Nothing more will ever arrive for this terminal — whatever's still held back (there's
      // no live process left to complete a split secret or an unterminated private-key block
      // against) is committed now rather than waiting out the idle timer.
      this.forceFlushCarry(session);
      this.flush(session);
      session.proc = null;
      info.status = 'exited';
      info.exitCode = exitCode;
      this.db
        .update(terminalSessions)
        .set({ status: 'exited', exitCode, endedAt: Date.now() })
        .where(eq(terminalSessions.id, id))
        .run();
      this.bus.emit('terminal.exit', { terminalId: id, exitCode }, [
        Topics.terminal(id),
        Topics.global,
      ]);
      session.onExit?.(exitCode);
      this.pruneExited();
    });
    this.bus.emit('terminal.created', { terminal: info }, [
      Topics.global,
      ...(info.projectId ? [Topics.project(info.projectId)] : []),
    ]);
    return info;
  }

  get(id: string): TerminalInfo & { scrollback: string } {
    const s = this.require(id);
    return { ...s.info, scrollback: s.scrollback };
  }

  list(filter: { projectId?: string; kind?: TerminalInfo['kind'] } = {}): TerminalInfo[] {
    return [...this.sessions.values()]
      .map((s) => s.info)
      .filter(
        (i) =>
          (!filter.projectId || i.projectId === filter.projectId) &&
          (!filter.kind || i.kind === filter.kind),
      );
  }

  private redact: Redactor | null = null;

  /** Applied to terminal output before it is kept or broadcast. */
  setRedactor(r: Redactor): void {
    this.redact = r;
  }

  write(id: string, data: string): void {
    const s = this.require(id);
    if (!s.proc) throw new AppError(409, 'TERMINAL_EXITED', 'Terminal has exited');
    s.proc.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.require(id);
    s.proc?.resize(Math.max(10, Math.min(cols, 500)), Math.max(4, Math.min(rows, 200)));
  }

  kill(id: string): void {
    killProc(this.require(id).proc);
  }

  /** Remove a terminal entirely (killing it first if needed). */
  remove(id: string): void {
    const s = this.require(id);
    killProc(s.proc);
    if (s.flushTimer) clearTimeout(s.flushTimer);
    if (s.carryTimer) clearTimeout(s.carryTimer);
    this.sessions.delete(id);
  }

  closeAll(): void {
    this.closed = true;
    for (const s of this.sessions.values()) {
      if (s.flushTimer) clearTimeout(s.flushTimer);
      if (s.carryTimer) clearTimeout(s.carryTimer);
      killProc(s.proc);
    }
    this.sessions.clear();
  }

  /**
   * Redacts a new chunk together with whatever was already held back, then commits
   * everything safe to release — see `splitRedactedCarry` for what "safe" means and why a
   * per-chunk `redact(chunk)` can't catch a secret split across two chunks.
   */
  private ingest(s: Session, chunk: string): void {
    const combined = s.redactCarry + chunk;
    const redacted = this.redact ? this.redact(combined) : combined;
    const { commit, carry } = splitRedactedCarry(redacted);
    s.redactCarry = carry;
    if (carry) {
      if (s.carryTimer) clearTimeout(s.carryTimer);
      s.carryDanglingSince = hasOpenAssignmentTail(carry)
        ? (s.carryDanglingSince ?? Date.now())
        : null;
      s.carryTimer = setTimeout(() => this.maybeFlushCarry(s), REDACT_CARRY_IDLE_MS).unref();
    } else {
      if (s.carryTimer) clearTimeout(s.carryTimer);
      s.carryTimer = null;
      s.carryDanglingSince = null;
    }
    if (commit) this.commit(s, commit);
  }

  /**
   * Idle-timeout handler: flushes held-back output, unless it still looks like a credential
   * assignment whose value hasn't arrived yet (`hasOpenAssignmentTail`) and hasn't already been
   * waiting past `REDACT_DANGLING_MAX_MS` — in which case it's given one more idle period before
   * being released regardless, so a value that never arrives can't hold output back forever.
   */
  private maybeFlushCarry(s: Session): void {
    if (
      s.carryDanglingSince !== null &&
      Date.now() - s.carryDanglingSince < REDACT_DANGLING_MAX_MS
    ) {
      s.carryTimer = setTimeout(() => this.maybeFlushCarry(s), REDACT_CARRY_IDLE_MS).unref();
      return;
    }
    this.forceFlushCarry(s);
  }

  /**
   * Unconditionally commits whatever's currently held back — on terminal exit/removal, or once
   * `maybeFlushCarry` gives up waiting. Runs one more redaction pass first: harmless if the carry
   * is already fully redacted, but it's the only chance left to catch a dangling assignment whose
   * value showed up in this exact text without a further `ingest()` call seeing it (e.g. exit).
   */
  private forceFlushCarry(s: Session): void {
    if (s.carryTimer) {
      clearTimeout(s.carryTimer);
      s.carryTimer = null;
    }
    s.carryDanglingSince = null;
    if (!s.redactCarry) return;
    const data = this.redact ? this.redact(s.redactCarry) : s.redactCarry;
    s.redactCarry = '';
    this.commit(s, data);
  }

  private commit(s: Session, data: string): void {
    s.scrollback = (s.scrollback + data).slice(-SCROLLBACK_BYTES);
    s.pending += data;
    s.flushTimer ??= setTimeout(() => this.flush(s), FLUSH_MS);
  }

  private flush(s: Session) {
    if (s.flushTimer) clearTimeout(s.flushTimer);
    s.flushTimer = null;
    if (!s.pending) return;
    const data = s.pending;
    s.pending = '';
    this.bus.emit(
      'terminal.output',
      { terminalId: s.info.id, data },
      [Topics.terminal(s.info.id)],
      { transient: true },
    );
  }

  private pruneExited() {
    const exited = [...this.sessions.values()]
      .filter((s) => s.info.status === 'exited')
      .sort((a, b) => a.info.createdAt - b.info.createdAt);
    for (const s of exited.slice(0, Math.max(0, exited.length - MAX_EXITED)))
      this.sessions.delete(s.info.id);
  }

  private require(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw notFound('Terminal');
    return s;
  }
}
