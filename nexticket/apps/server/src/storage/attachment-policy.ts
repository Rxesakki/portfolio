import type { SettingsService } from '../services/settings.js';
import { extensionOf } from './attachment-store.js';

/** Upper bound regardless of settings: requests are buffered in memory. */
export const HARD_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export interface AttachmentPolicy {
  maxBytes: number;
  maxMb: number;
  allowed: Set<string>;
}

export async function loadAttachmentPolicy(settings: SettingsService): Promise<AttachmentPolicy> {
  const maxMb = await settings.getNumber('attachments.max_size_mb', 25);
  const allowed = new Set((await settings.get<string[]>('attachments.allowed_extensions', [])).map((e) => String(e).toLowerCase()));
  return { maxMb, maxBytes: Math.min(maxMb * 1024 * 1024, HARD_MAX_UPLOAD_BYTES), allowed };
}

/** Why a file of this name and size is refused, or null. Checked before downloading or storing. */
export function attachmentProblem(policy: AttachmentPolicy, name: string, size: number): string | null {
  if (size > policy.maxBytes) return `larger than ${policy.maxMb} MB`;
  const ext = extensionOf(name);
  if (!ext) return 'no file extension';
  if (!policy.allowed.has(ext)) return `.${ext} files are not allowed`;
  return null;
}

/**
 * Executables renamed to an allowed extension (invoice.pdf that is really a .exe) are refused
 * by their first bytes: Windows PE ("MZ"), ELF, Mach-O.
 */
export function executableContent(bytes: Buffer): boolean {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true;
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x7f454c46) return true;
  if (bytes.length >= 4) {
    const magic = bytes.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return true;
  }
  return false;
}
