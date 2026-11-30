import {
  DEFAULT_SECRET_TARGETS,
  SECRETS_PER_PROJECT_MAX,
  SECRET_VALUE_MAX,
  secretKeyProblem,
  type ImportProjectSecretsResult,
  type ProjectSecretDto,
  type SecretTarget,
} from '@ai-harness/shared';
import { and, asc, count, eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { projectSecrets } from '../db/schema';
import type { EventBus } from '../events/bus';
import { badRequest, notFound } from '../http/errors';
import { parseDotenv } from '../lib/dotenv';
import { newId } from '../lib/id';
import type { SecretStore } from './secrets';

/** Environment variables a project's processes get for one target. */
export type ProjectEnvProvider = (
  projectId: string,
  target: SecretTarget,
) => Record<string, string>;

export interface ProjectSecretsDeps {
  db: Db;
  bus: EventBus;
  store: SecretStore;
  log: { warn: (o: unknown, m?: string) => void };
}

export interface UpsertSecret {
  value?: string;
  description?: string | null;
  targets?: SecretTarget[];
}

type Row = typeof projectSecrets.$inferSelect;

/** Encrypted-store name for one project secret. The name is the AES-GCM AAD, binding value to project. */
const storeName = (projectId: string, key: string) => `${storePrefix(projectId)}${key}`;
const storePrefix = (projectId: string) => `project:${projectId}:`;

const toDto = (r: Row): ProjectSecretDto => ({
  key: r.key,
  description: r.description,
  targets: r.targets,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/**
 * Per-project environment secrets. Metadata lives in `project_secrets`; values go through
 * the shared encrypted SecretStore, so they are also masked in run logs and terminals.
 * Callers are responsible for checking the project exists.
 */
export class ProjectSecretsService {
  constructor(private readonly d: ProjectSecretsDeps) {}

  /** Remove the encrypted values when a project is deleted (its metadata rows cascade). */
  attach(): void {
    this.d.bus.subscribe((e) => {
      if (e.type === 'project.deleted')
        this.d.store.deleteByPrefix(storePrefix(e.payload.projectId));
    });
  }

  list(projectId: string): ProjectSecretDto[] {
    return this.d.db
      .select()
      .from(projectSecrets)
      .where(eq(projectSecrets.projectId, projectId))
      .orderBy(asc(projectSecrets.key))
      .all()
      .map(toDto);
  }

  upsert(projectId: string, key: string, input: UpsertSecret): ProjectSecretDto {
    const problem = secretKeyProblem(key);
    if (problem) throw badRequest(problem);
    if (input.value !== undefined) assertValue(input.value);
    const existing = this.row(projectId, key);
    if (!existing && input.value === undefined)
      throw badRequest('A value is required for a new secret');
    if (!existing) this.assertCapacity(projectId, 1);

    // One SQLite connection: the SecretStore writes join this transaction.
    this.d.db.transaction(() => {
      if (input.value !== undefined) this.d.store.set(storeName(projectId, key), input.value);
      if (existing) {
        this.d.db
          .update(projectSecrets)
          .set({
            ...(input.description !== undefined && { description: input.description || null }),
            ...(input.targets && { targets: dedupe(input.targets) }),
            updatedAt: Date.now(),
          })
          .where(eq(projectSecrets.id, existing.id))
          .run();
      } else {
        this.d.db
          .insert(projectSecrets)
          .values({
            id: newId('psec'),
            projectId,
            key,
            description: input.description || null,
            targets: dedupe(input.targets ?? DEFAULT_SECRET_TARGETS),
          })
          .run();
      }
    });
    return toDto(this.row(projectId, key)!);
  }

  remove(projectId: string, key: string): void {
    const existing = this.row(projectId, key);
    if (!existing) throw notFound(`Secret ${key}`);
    this.d.db.transaction(() => {
      this.d.db.delete(projectSecrets).where(eq(projectSecrets.id, existing.id)).run();
      this.d.store.delete(storeName(projectId, key));
    });
  }

  /** Import a pasted `.env` file. Existing keys get the new value; their targets are kept. */
  importDotenv(
    projectId: string,
    text: string,
    targets?: SecretTarget[],
  ): ImportProjectSecretsResult {
    const { entries, invalidLines } = parseDotenv(text);
    const result: ImportProjectSecretsResult = {
      imported: [],
      skipped: invalidLines.map((n) => ({ key: `line ${n}`, reason: 'Not a KEY=value line' })),
    };
    const valid = entries.filter(({ key, value }) => {
      const reason = secretKeyProblem(key) ?? valueProblem(value);
      if (reason) result.skipped.push({ key, reason });
      return !reason;
    });
    const added = valid.filter(({ key }) => !this.row(projectId, key)).length;
    this.assertCapacity(projectId, added);
    this.d.db.transaction(() => {
      for (const { key, value } of valid) {
        const isNew = !this.row(projectId, key);
        this.upsert(projectId, key, { value, ...(isNew && targets && { targets }) });
        result.imported.push(key);
      }
    });
    return result;
  }

  /** Decrypted variables for `target`. A value that can't be decrypted is skipped, not fatal. */
  envFor: ProjectEnvProvider = (projectId, target) => {
    const env: Record<string, string> = {};
    const rows = this.d.db
      .select({ key: projectSecrets.key, targets: projectSecrets.targets })
      .from(projectSecrets)
      .where(eq(projectSecrets.projectId, projectId))
      .all();
    for (const r of rows) {
      if (!r.targets.includes(target)) continue;
      try {
        const v = this.d.store.get(storeName(projectId, r.key));
        if (v !== null) env[r.key] = v;
      } catch (err) {
        this.d.log.warn({ err, projectId, key: r.key }, 'project secret could not be decrypted');
      }
    }
    return env;
  };

  private row(projectId: string, key: string): Row | undefined {
    return this.d.db
      .select()
      .from(projectSecrets)
      .where(and(eq(projectSecrets.projectId, projectId), eq(projectSecrets.key, key)))
      .get();
  }

  private assertCapacity(projectId: string, adding: number): void {
    if (!adding) return;
    const [{ n } = { n: 0 }] = this.d.db
      .select({ n: count() })
      .from(projectSecrets)
      .where(eq(projectSecrets.projectId, projectId))
      .all();
    if (n + adding > SECRETS_PER_PROJECT_MAX)
      throw badRequest(`A project can have at most ${SECRETS_PER_PROJECT_MAX} secrets`);
  }
}

function valueProblem(value: string): string | null {
  if (!value) return 'Value is empty';
  if (value.length > SECRET_VALUE_MAX) return `Value is longer than ${SECRET_VALUE_MAX} characters`;
  if (value.includes('\0')) return 'Value contains a NUL character';
  return null;
}

function assertValue(value: string): void {
  const problem = valueProblem(value);
  if (problem) throw badRequest(problem);
}

const dedupe = (targets: readonly SecretTarget[]): SecretTarget[] => [...new Set(targets)];
