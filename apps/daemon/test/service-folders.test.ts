import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  missingServiceFolders,
  resolveServiceCwd,
  tidyServiceCwd,
} from '../src/services/service-folders';

const root = mkdtempSync(join(tmpdir(), 'svc-'));
mkdirSync(join(root, 'api'));
const own = basename(root);
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

describe('service folders', () => {
  it('tidies paths without touching the disk', () => {
    expect(tidyServiceCwd('./api/')).toBe('api');
    expect(tidyServiceCwd('web\\app')).toBe('web/app');
    expect(tidyServiceCwd('.')).toBeNull();
    expect(tidyServiceCwd('')).toBeNull();
    expect(tidyServiceCwd(undefined)).toBeNull();
  });

  it('reads the project’s own name as the root when no such subfolder exists', () => {
    expect(resolveServiceCwd(root, own)).toBeNull();
    expect(resolveServiceCwd(root, `${own}/api/`)).toBe('api');
    expect(resolveServiceCwd(root, 'api')).toBe('api');
    expect(resolveServiceCwd(root, 'nope')).toBe('nope');
  });

  it('keeps a real subfolder that shares the project’s name', () => {
    mkdirSync(join(root, own));
    expect(resolveServiceCwd(root, own)).toBe(own);
    rmSync(join(root, own), { recursive: true, force: true });
  });

  it('lists folders that don’t exist', () => {
    expect(missingServiceFolders(root, [null, 'api', 'nope'])).toEqual(['nope']);
  });
});
