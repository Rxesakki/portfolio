import { hash, verify } from '@node-rs/argon2';

// Algorithm.Argon2id from @node-rs/argon2 (a const enum, which isolatedModules can't import).
const ARGON2ID = 2;

/**
 * Argon2id with OWASP-recommended parameters (19 MiB memory, 2 iterations, 1 lane).
 * Hashes embed their parameters, so these can be raised later without breaking old hashes;
 * needsRehash() lets login upgrade them transparently.
 */
const PARAMS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export async function hashPassword(password: string): Promise<string> {
  return hash(password, PARAMS);
}

export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(storedHash, password);
  } catch {
    return false; // malformed hash
  }
}

export function needsRehash(storedHash: string): boolean {
  return !storedHash.startsWith(`$argon2id$v=19$m=${PARAMS.memoryCost},t=${PARAMS.timeCost},p=${PARAMS.parallelism}$`);
}

/** Verified against when the account doesn't exist, so response time doesn't reveal which usernames are real. */
let dummyHash: Promise<string> | undefined;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('nexticket-timing-equaliser-not-a-real-password');
  return dummyHash;
}

const COMMON = new Set([
  'password1234', 'password12345', 'password123456', 'qwerty123456', '123456789012',
  'welcome12345', 'admin1234567', 'administrator', 'letmein12345', 'changeme1234',
]);

/**
 * Password policy: 12-128 characters, at least one letter and one digit, not a well-known
 * password, and not containing the user's username or email local part.
 * Returns a list of problems (empty = acceptable).
 */
export function passwordProblems(password: string, context: { username?: string; email?: string } = {}): string[] {
  const problems: string[] = [];
  if (password.length < 12) problems.push('must be at least 12 characters');
  if (password.length > 128) problems.push('must be at most 128 characters');
  if (!/[A-Za-z]/.test(password)) problems.push('must contain a letter');
  if (!/[0-9]/.test(password)) problems.push('must contain a digit');
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) problems.push('is too common');
  const fragments = [context.username, context.email?.split('@')[0]]
    .filter((f): f is string => !!f && f.length >= 4)
    .map((f) => f.toLowerCase());
  if (fragments.some((f) => lower.includes(f))) problems.push('must not contain your username or email');
  return problems;
}
