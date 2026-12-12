import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface StoredFile {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
}

const KEY_PATTERN = /^(attachments|reports)\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/;

/**
 * Attachment and report files on the filesystem (Modules 16-17); MySQL holds only metadata.
 * Keys are server-generated (attachments|reports/YYYY/MM/<uuid>) and never derived from the original file name,
 * so a name like "../../etc/passwd" can't influence where anything is written. Files are written
 * to a temporary name and renamed into place, owner-readable only.
 */
export class AttachmentStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  resolve(storageKey: string): string {
    if (!KEY_PATTERN.test(storageKey)) throw new Error('Invalid storage key');
    const full = path.resolve(this.root, storageKey);
    if (!full.startsWith(this.root + path.sep)) throw new Error('Invalid storage key');
    return full;
  }

  async put(bytes: Buffer, at = new Date(), area: 'attachments' | 'reports' = 'attachments'): Promise<StoredFile> {
    const storageKey = `${area}/${at.getUTCFullYear()}/${String(at.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}`;
    const full = this.resolve(storageKey);
    await mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
    const tmp = `${full}.part`;
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    await rename(tmp, full);
    return { storageKey, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length };
  }

  async remove(storageKey: string): Promise<void> {
    await rm(this.resolve(storageKey), { force: true });
  }
}

/**
 * Safe display name for a stored attachment: no path, no control or reserved characters,
 * at most 255 characters with the extension kept.
 */
export function safeFileName(name: string | null | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  let clean = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  if (!clean) clean = 'attachment';
  if (clean.length > 255) {
    const ext = path.extname(clean).slice(0, 20);
    clean = clean.slice(0, 255 - ext.length) + ext;
  }
  return clean;
}

/** Lower-case extension without the dot ('' when there is none). */
export function extensionOf(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return ext.startsWith('.') ? ext.slice(1) : '';
}
