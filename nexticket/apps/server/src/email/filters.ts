import { createContext, Script } from 'node:vm';

/**
 * Decides whether an incoming email may become a ticket (Module 04: exclude newsletters, spam,
 * automated notifications, unwanted senders and configured subjects).
 *
 * Order of evaluation:
 *  1. Mail sent by one of NexTicket's own mailboxes is always excluded (prevents reply loops).
 *  2. A matching INCLUDE rule accepts the mail (allow-list beats everything below).
 *  3. A matching EXCLUDE rule excludes it.
 *  4. Built-in detection of automated mail: Auto-Submitted (RFC 3834), Precedence bulk/junk/list,
 *     and Exchange's spam confidence level (SCL >= 5).
 *  5. Otherwise accepted.
 */

export const FILTER_RULE_TYPES = [
  'SENDER_EMAIL',
  'SENDER_DOMAIN',
  'SENDER_CONTAINS',
  'SUBJECT_CONTAINS',
  'SUBJECT_REGEX',
  'HEADER_PRESENT',
] as const;
export type FilterRuleType = (typeof FILTER_RULE_TYPES)[number];

export interface FilterRule {
  id: number;
  ruleType: FilterRuleType;
  pattern: string;
  action: 'EXCLUDE' | 'INCLUDE';
  description: string | null;
}

export interface FilterInput {
  senderEmail: string | null;
  subject: string | null;
  /** Lower-case header names. Null when headers could not be read. */
  headers: Map<string, string> | null;
}

export interface FilterVerdict {
  accept: boolean;
  reason: string | null;
  ruleId: number | null;
}

const SPAM_SCL = 5;

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/**
 * Rejects regular expressions that can backtrack catastrophically (nested or adjacent
 * quantifiers on groups, backreferences) or don't compile. Patterns come from administrators,
 * but subjects come from anyone on the internet, so a bad pattern would be a remote DoS.
 */
export function regexProblem(pattern: string): string | null {
  if (pattern.length > 255) return 'is too long';
  if (/\\[1-9]|\\k</.test(pattern)) return 'must not use backreferences';
  if (/\(\?<?[=!]/.test(pattern)) return 'must not use lookaround';
  // A repeated group containing a quantifier or an alternation: (a+)+, (\w*)*, (a|aa)+, (x|y){2,}
  if (/\((?:[^()\\]|\\.)*[+*}|](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) {
    return 'must not repeat a group that contains a quantifier or alternation';
  }
  const unbounded = pattern.replace(/\\./g, '').replace(/\[[^\]]*\]/g, '').match(/[+*]|\{\d+,\}/g)?.length ?? 0;
  if (unbounded > 4) return 'has too many repeating parts (max 4)';
  try {
    new RegExp(pattern, 'iu');
  } catch {
    return 'is not a valid regular expression';
  }
  return null;
}

/** Hard limit per regex test. Subjects come from anyone on the internet. */
const REGEX_TIMEOUT_MS = 50;
const regexScript = new Script('re.test(s)');
const regexSandbox = createContext({ re: /$^/, s: '' });

/**
 * Runs a regex test that V8 interrupts after REGEX_TIMEOUT_MS, so even a pattern that slips
 * past regexProblem() can't stall the sync on a crafted subject. A timeout counts as no match.
 */
export function safeRegexTest(re: RegExp, input: string): boolean {
  regexSandbox.re = re;
  regexSandbox.s = input;
  try {
    return regexScript.runInContext(regexSandbox, { timeout: REGEX_TIMEOUT_MS }) === true;
  } catch {
    return false;
  } finally {
    regexSandbox.s = '';
  }
}

const compiled = new Map<string, RegExp | null>();
function compile(pattern: string): RegExp | null {
  if (!compiled.has(pattern)) {
    compiled.set(pattern, regexProblem(pattern) ? null : new RegExp(pattern, 'iu'));
    if (compiled.size > 500) compiled.delete(compiled.keys().next().value as string);
  }
  return compiled.get(pattern) ?? null;
}

export function ruleMatches(rule: FilterRule, input: FilterInput): boolean {
  const sender = (input.senderEmail ?? '').toLowerCase();
  const subject = input.subject ?? '';
  const p = rule.pattern;
  switch (rule.ruleType) {
    case 'SENDER_EMAIL':
      return sender !== '' && sender === p.toLowerCase();
    case 'SENDER_DOMAIN': {
      if (!sender) return false;
      const d = domainOf(sender);
      const want = p.toLowerCase().replace(/^@/, '');
      return d === want || d.endsWith(`.${want}`);
    }
    case 'SENDER_CONTAINS':
      return sender.includes(p.toLowerCase());
    case 'SUBJECT_CONTAINS':
      return subject.toLowerCase().includes(p.toLowerCase());
    case 'SUBJECT_REGEX':
    {
      const re = compile(p);
      return re ? safeRegexTest(re, subject.slice(0, 998)) : false;
    }
    case 'HEADER_PRESENT':
      return input.headers?.has(p.toLowerCase()) ?? false;
  }
}

function describe(rule: FilterRule): string {
  return (rule.description?.trim() || `${rule.ruleType} ${rule.pattern}`).slice(0, 200);
}

function builtInReason(headers: Map<string, string> | null): string | null {
  if (!headers) return null;
  const autoSubmitted = headers.get('auto-submitted')?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return 'Automated message (Auto-Submitted)';
  const precedence = headers.get('precedence')?.trim().toLowerCase();
  if (precedence === 'bulk' || precedence === 'junk' || precedence === 'list') return `Bulk mail (Precedence: ${precedence})`;
  const scl = Number(headers.get('x-ms-exchange-organization-scl'));
  if (Number.isFinite(scl) && scl >= SPAM_SCL) return `Spam (SCL ${scl})`;
  return null;
}

export function evaluateFilters(input: FilterInput, rules: readonly FilterRule[], ownAddresses: ReadonlySet<string>): FilterVerdict {
  const sender = input.senderEmail?.toLowerCase() ?? null;
  if (!sender) return { accept: false, reason: 'No sender address', ruleId: null };
  if (ownAddresses.has(sender)) return { accept: false, reason: 'Sent by a NexTicket mailbox', ruleId: null };

  const include = rules.find((r) => r.action === 'INCLUDE' && ruleMatches(r, input));
  if (include) return { accept: true, reason: null, ruleId: include.id };
  const exclude = rules.find((r) => r.action === 'EXCLUDE' && ruleMatches(r, input));
  if (exclude) return { accept: false, reason: describe(exclude), ruleId: exclude.id };
  const builtIn = builtInReason(input.headers);
  if (builtIn) return { accept: false, reason: builtIn, ruleId: null };
  return { accept: true, reason: null, ruleId: null };
}
