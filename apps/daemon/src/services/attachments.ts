import type { AttachmentDto, AttachmentPreviewDto, StagedAttachmentDto } from '@ai-harness/shared';
import JSZip from 'jszip';
import {
  existsSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { badRequest, notFound } from '../http/errors';
import { isWithin } from '../lib/paths';
import { excludeProjectDataDir, projectDataDir } from '../lib/project-data-dir';
import { newId } from '../lib/id';

/** Where a project's attachments live (inside its data folder, so never committed). */
const attachDir = (projectRoot: string) => join(projectDataDir(projectRoot), 'attachments');
/** Staged uploads not claimed by a project within this time are removed. */
const STAGING_TTL_MS = 24 * 60 * 60_000;

/** Windows releases file handles asynchronously; retry instead of failing with EPERM. */
const RM_DIR = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

const ATTACHMENT_ID_RE = /^att_[a-z0-9]+$/;
const STAGED_ID_RE = /^stg_[a-z0-9]+$/;
const PREVIEW_BYTES = 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};
const TEXT_FILE =
  /\.(txt|md|json|csv|tsv|xml|html?|css|scss|ya?ml|toml|ini|log|[cm]?[jt]sx?|py|go|rs|java|kt|swift|sql|sh|c|h|cpp)$/i;

/** Keep the upload separate from the store's own metadata on case-insensitive filesystems. */
const storedName = (name: string) => (name.toLowerCase() === 'meta.json' ? `upload-${name}` : name);

export interface AttachmentFile {
  name: string;
  path: string;
  mime: string;
  size: number;
  textPath: string | null;
  isText: boolean;
}

export interface UploadedFile {
  filename: string;
  mimetype: string;
  data: Buffer;
}

interface StagedMeta extends StagedAttachmentDto {
  /** File name inside the staging folder. */
  file: string;
  stagedAt: number;
}

export interface AttachmentStoreDeps {
  /** AI_HARNESS_HOME/attachments: staging for uploads made before a project exists. */
  root: string;
  log: { warn: (obj: unknown, msg: string) => void };
}

/**
 * Files people attach to requirements. Chat uploads go straight into the project; uploads
 * from the new-project wizard are staged under AI_HARNESS_HOME until the project exists,
 * then claimed into it. Word files also get a plain-text copy, because the agent CLIs
 * can read text, PDFs and images but not .docx.
 */
export class AttachmentStore {
  private readonly stagingDir: string;

  constructor(private readonly deps: AttachmentStoreDeps) {
    this.stagingDir = join(deps.root, 'staging');
  }

  async saveToProject(projectRoot: string, file: UploadedFile): Promise<AttachmentDto> {
    const id = newId('att');
    const name = safeName(file.filename);
    const dir = join(attachDir(projectRoot), id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, storedName(name));
    writeFileSync(path, file.data);
    const textPath = await this.writeTextCopy(dir, name, file.data);
    const meta: AttachmentDto = {
      id,
      name,
      mime: file.mimetype || 'application/octet-stream',
      size: file.data.length,
      path,
      textPath,
    };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    excludeProjectDataDir(projectRoot);
    return meta;
  }

  load(projectRoot: string, id: string): AttachmentDto {
    if (!ATTACHMENT_ID_RE.test(id)) throw badRequest('Invalid attachment id');
    const metaPath = join(attachDir(projectRoot), id, 'meta.json');
    if (!existsSync(metaPath)) throw badRequest(`Attachment ${id} not found`);
    return JSON.parse(readFileSync(metaPath, 'utf8')) as AttachmentDto;
  }

  /** Resolve an original upload through its own project's or staging metadata. */
  file(projectRoot: string | null, id: string): AttachmentFile {
    if (projectRoot === null) {
      const meta = this.readStaged(id);
      const dir = join(this.stagingDir, id);
      return this.describeFile(dir, join(dir, meta.file), meta);
    }
    const meta = this.load(projectRoot, id);
    return this.describeFile(join(attachDir(projectRoot), id), meta.path, meta);
  }

  async preview(projectRoot: string | null, id: string): Promise<AttachmentPreviewDto> {
    const file = this.file(projectRoot, id);
    if (file.mime.startsWith('image/')) return { kind: 'image', text: null, truncated: false };
    if (file.mime === 'application/pdf') return { kind: 'pdf', text: null, truncated: false };
    if (extname(file.name).toLowerCase() === '.docx') {
      try {
        const text =
          file.textPath && existsSync(file.textPath)
            ? readFileSync(this.filePath(dirname(file.path), file.textPath), 'utf8')
            : await docxToText(readFileSync(file.path));
        return {
          kind: 'text',
          text: text.slice(0, PREVIEW_BYTES),
          truncated: text.length > PREVIEW_BYTES,
        };
      } catch (err) {
        this.deps.log.warn({ err, id }, 'could not preview a Word attachment');
        return { kind: 'unsupported', text: null, truncated: false };
      }
    }
    if (!file.isText) return { kind: 'unsupported', text: null, truncated: false };
    const fd = openSync(file.path, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(file.size, PREVIEW_BYTES));
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const data = buffer.subarray(0, read);
      if (data.includes(0)) return { kind: 'unsupported', text: null, truncated: false };
      return { kind: 'text', text: data.toString('utf8'), truncated: file.size > read };
    } finally {
      closeSync(fd);
    }
  }

  private describeFile(
    dir: string,
    path: string,
    meta: AttachmentDto | StagedMeta,
  ): AttachmentFile {
    const checked = this.filePath(dir, path);
    const ext = extname(meta.name).toLowerCase();
    return {
      name: meta.name,
      path: checked,
      mime: IMAGE_TYPES[ext] ?? (ext === '.pdf' ? 'application/pdf' : 'application/octet-stream'),
      size: statSync(checked).size,
      textPath: 'textPath' in meta ? (meta.textPath ?? null) : null,
      isText: meta.mime.startsWith('text/') || TEXT_FILE.test(meta.name),
    };
  }

  private filePath(dir: string, path: string): string {
    if (!existsSync(path)) throw notFound('Attachment file');
    const real = realpathSync(path);
    if (!isWithin(realpathSync(dir), real)) throw badRequest('Invalid attachment path');
    if (!statSync(real).isFile()) throw notFound('Attachment file');
    return real;
  }

  /** Keep an upload until a project claims it (new-project wizard). */
  stage(file: UploadedFile): StagedAttachmentDto {
    this.sweepStaging();
    const id = newId('stg');
    const name = safeName(file.filename);
    const dir = join(this.stagingDir, id);
    mkdirSync(dir, { recursive: true });
    const fileName = storedName(name);
    writeFileSync(join(dir, fileName), file.data);
    const meta: StagedMeta = {
      id,
      name,
      mime: file.mimetype || 'application/octet-stream',
      size: file.data.length,
      file: fileName,
      stagedAt: Date.now(),
    };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    return { id, name, mime: meta.mime, size: meta.size };
  }

  /**
   * Move staged uploads into a project. Every id is checked before anything moves, so a
   * bad id leaves all files staged.
   */
  async claim(projectRoot: string, stagedIds: string[]): Promise<AttachmentDto[]> {
    const staged = stagedIds.map((id) => this.readStaged(id));
    const saved: AttachmentDto[] = [];
    for (const s of staged) {
      const dir = join(this.stagingDir, s.id);
      saved.push(
        await this.saveToProject(projectRoot, {
          filename: s.name,
          mimetype: s.mime,
          data: readFileSync(join(dir, s.file)),
        }),
      );
      rmSync(dir, RM_DIR);
    }
    return saved;
  }

  /** Remove staged uploads that were never claimed (wizard abandoned). */
  sweepStaging(now = Date.now()): void {
    if (!existsSync(this.stagingDir)) return;
    for (const id of readdirSync(this.stagingDir)) {
      const dir = join(this.stagingDir, id);
      try {
        if (now - statSync(dir).mtimeMs > STAGING_TTL_MS) rmSync(dir, RM_DIR);
      } catch (err) {
        this.deps.log.warn({ err, dir }, 'could not clean up a staged attachment');
      }
    }
  }

  /** Throws unless every id is a staged upload that can still be claimed. */
  assertStaged(stagedIds: string[]): void {
    for (const id of stagedIds) this.readStaged(id);
  }

  private readStaged(id: string): StagedMeta {
    if (!STAGED_ID_RE.test(id)) throw badRequest('Invalid upload id');
    const metaPath = join(this.stagingDir, id, 'meta.json');
    if (!existsSync(metaPath))
      throw badRequest('An attached file expired or was already used — attach it again');
    return JSON.parse(readFileSync(metaPath, 'utf8')) as StagedMeta;
  }

  /** A `.txt` copy of a Word document next to it, or null for other files. */
  private async writeTextCopy(dir: string, name: string, data: Buffer): Promise<string | null> {
    if (extname(name).toLowerCase() !== '.docx') return null;
    try {
      const text = await docxToText(data);
      if (!text.trim()) return null;
      const path = join(dir, `${basename(name, extname(name))}.txt`);
      writeFileSync(path, text);
      return path;
    } catch (err) {
      // Not a valid .docx: keep the original only; the agent may still make sense of it.
      this.deps.log.warn({ err, name }, 'could not extract text from a Word document');
      return null;
    }
  }
}

function safeName(filename: string): string {
  return (
    basename(filename)
      .replace(/[^\w.\- ]+/g, '_')
      .slice(0, 120) || 'file'
  );
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Paragraph text of a .docx (WordprocessingML), one paragraph per line. */
export async function docxToText(data: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(data);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (xml === undefined) throw new Error('word/document.xml missing');
  return xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(br|cr)\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|apos);/g, (_m: string, e: string) => XML_ENTITIES[e]!)
    .replace(/&#(x?)([0-9a-f]+);/gi, (_m: string, hex: string, n: string) =>
      String.fromCodePoint(parseInt(n, hex ? 16 : 10)),
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
