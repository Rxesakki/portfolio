/**
 * Was the From address of an inbound email authenticated by the receiving Exchange server?
 *
 * The From header is chosen by whoever sends the mail, so on its own it proves nothing. Exchange
 * Online records what it verified:
 *  - X-MS-Exchange-Organization-AuthAs: Internal for mail from inside the organisation. Exchange
 *    removes X-MS-Exchange-Organization-* headers from mail arriving from outside, so this
 *    can't be forged from outside.
 *  - Authentication-Results (the receiving server's, i.e. the first one) with dmarc=pass or
 *    compauth=pass for mail from other organisations.
 * Headers is keyed by lower-case name, first occurrence (the receiving server's own).
 */
export function senderVerified(headers: Map<string, string>, fromAddress: string | null | undefined): boolean {
  if (headers.get('x-ms-exchange-organization-authas')?.trim().toLowerCase() === 'internal') return true;
  const results = (headers.get('authentication-results') ?? '').toLowerCase();
  if (!results) return false;
  const domain = (fromAddress ?? '').toLowerCase().split('@')[1] ?? '';
  if (/\bcompauth=pass\b/.test(results)) return true;
  // DMARC pass only counts when it is about the From domain.
  const dmarc = /\bdmarc=pass\b[^;]*?header\.from=([a-z0-9.-]+)/.exec(results);
  return !!dmarc && !!domain && (dmarc[1] === domain || domain.endsWith(`.${dmarc[1]}`));
}
