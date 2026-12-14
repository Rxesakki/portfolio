import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createGzip } from 'node:zlib';

/**
 * NexTicket backup archive (Module 20).
 *
 *   [magic "NTBK"][version 1][salt 16][iv 12][AES-256-GCM ciphertext of gzip(JSON lines)][tag 16]
 *
 * The key is derived (HKDF-SHA256, per-file salt) from NEXTICKET_ENCRYPTION_KEY, so a copied
 * backup file is useless without the server's key, and any change to the file fails the
 * authentication tag. Keep the key safe and separate from backups: without it a backup
 * cannot be restored.
 *
 * Lines: a header, then for each table its CREATE statement and its rows in batches, then
 * attachment files in base64 chunks, then a trailer with row counts and file totals that
 * verification checks against what it actually read.
 */

const MAGIC = Buffer.from('NTBK');
const VERSION = 1;
const SALT = 16;
const IV = 12;
const TAG = 16;
export const HEADER_BYTES = MAGIC.length + 1 + SALT + IV;

export type Cell = null | string | { b: string };
export type BackupLine =
  | { type: 'header'; format: 'nexticket-backup'; version: 1; createdAt: string; appVersion: string; schemaVersion: number; includesAttachments: boolean }
  | { type: 'table'; name: string; create: string; columns: string[]; rowsIncluded: boolean }
  | { type: 'rows'; table: string; rows: Cell[][] }
  | { type: 'file'; key: string; size: number; sha256: string }
  | { type: 'chunk'; data: string }
  | { type: 'end'; tables: Record<string, number>; files: number; fileBytes: number; hashes?: Record<string, string> };

function deriveKey(master: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', master, salt, 'nexticket-backup-v1', 32));
}

export interface BackupWriter {
  write(line: BackupLine): Promise<void>;
  /** Ends the archive; resolves with the size and SHA-256 of the whole file. */
  finish(): Promise<{ sizeBytes: number; sha256: string }>;
  abort(): void;
}

export function createBackupWriter(filePath: string, masterKey: Buffer): BackupWriter {
  const salt = randomBytes(SALT);
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(masterKey, salt), iv);
  cipher.setAAD(Buffer.concat([MAGIC, Buffer.from([VERSION])]));
  const hash = createHash('sha256');
  let size = 0;
  let headerSent = false;
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, iv]);
  const frame = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (!headerSent) {
        headerSent = true;
        hash.update(header);
        size += header.length;
        this.push(header);
      }
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
    flush(cb) {
      if (!headerSent) {
        headerSent = true;
        hash.update(header);
        size += header.length;
        this.push(header);
      }
      const tag = cipher.getAuthTag();
      hash.update(tag);
      size += tag.length;
      cb(null, tag);
    },
  });
  const gzip = createGzip({ level: 6 });
  const file = createWriteStream(filePath, { mode: 0o600, flags: 'wx' });
  const done = pipeline(gzip, cipher, frame, file);
  done.catch(() => {}); // surfaced by finish()
  return {
    async write(line) {
      if (!gzip.write(`${JSON.stringify(line)}\n`)) await once(gzip, 'drain');
    },
    async finish() {
      gzip.end();
      await done;
      return { sizeBytes: size, sha256: hash.digest('hex') };
    },
    abort() {
      gzip.destroy(new Error('aborted'));
    },
  };
}

export async function fileSha256(filePath: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * Reads an archive line by line. `onLine` runs before the authentication tag is checked
 * (that happens at the very end), so anything that changes data must first run a full
 * read with a no-op handler (see verify) and only act on a second read.
 */
export async function readBackup(filePath: string, masterKey: Buffer, onLine: (line: BackupLine) => Promise<void> | void): Promise<void> {
  const { size } = await stat(filePath);
  if (size < HEADER_BYTES + TAG) throw new Error('Not a NexTicket backup (file too small)');
  const fh = await open(filePath, 'r');
  const head = Buffer.alloc(HEADER_BYTES);
  const tag = Buffer.alloc(TAG);
  try {
    await fh.read(head, 0, HEADER_BYTES, 0);
    await fh.read(tag, 0, TAG, size - TAG);
  } finally {
    await fh.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a NexTicket backup');
  if (head[MAGIC.length] !== VERSION) throw new Error(`Unsupported backup version ${head[MAGIC.length]}`);
  const salt = head.subarray(MAGIC.length + 1, MAGIC.length + 1 + SALT);
  const iv = head.subarray(MAGIC.length + 1 + SALT);
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(masterKey, salt), iv);
  decipher.setAAD(Buffer.concat([MAGIC, Buffer.from([VERSION])]));
  decipher.setAuthTag(tag);

  let pending = '';
  // Decompressed chunks can end in the middle of a multi-byte character: decode as a stream.
  const decoder = new StringDecoder('utf8');
  const lines = new Writable({
    write(chunk: Buffer, _enc, cb) {
      pending += decoder.write(chunk);
      const parts = pending.split('\n');
      pending = parts.pop()!;
      (async () => {
        for (const p of parts) if (p) await onLine(JSON.parse(p) as BackupLine);
      })().then(() => cb(), cb);
    },
    final(cb) {
      pending += decoder.end();
      (async () => {
        if (pending) await onLine(JSON.parse(pending) as BackupLine);
      })().then(() => cb(), cb);
    },
  });
  try {
    await pipeline(createReadStream(filePath, { start: HEADER_BYTES, end: size - TAG - 1 }), decipher, createGunzip(), lines);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unable to authenticate|auth/i.test(msg)) throw new Error('The backup was changed or damaged, or was made with a different encryption key');
    throw err;
  }
}
