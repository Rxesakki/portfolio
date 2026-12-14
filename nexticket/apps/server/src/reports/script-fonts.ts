import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Indian scripts in report PDFs. Noto ships each script as its own font file without Latin
 * letters, so text is split into runs by script and each run is drawn with the right font
 * (a name like "அருண் (EMP-204)" uses two fonts on one line).
 */
export const SCRIPTS: { name: string; range: RegExp }[] = [
  { name: 'Devanagari', range: /[ऀ-ॿ꣠-ꣿ]/ },
  { name: 'Bengali', range: /[ঀ-৿]/ },
  { name: 'Gurmukhi', range: /[਀-੿]/ },
  { name: 'Gujarati', range: /[઀-૿]/ },
  { name: 'Tamil', range: /[஀-௿]/ },
  { name: 'Telugu', range: /[ఀ-౿]/ },
  { name: 'Kannada', range: /[ಀ-೿]/ },
  { name: 'Malayalam', range: /[ഀ-ൿ]/ },
];
const ANY_SCRIPT = /[ऀ-ൿ꣠-ꣿ]/;
/** Spaces and joiners (ZWNJ/ZWJ) stay in the run they are in. */
const NEUTRAL = /[\s‌‍]/;

export function hasIndicScript(s: string): boolean {
  return ANY_SCRIPT.test(s);
}

export function scriptOf(ch: string): string | null {
  for (const s of SCRIPTS) if (s.range.test(ch)) return s.name;
  return null;
}

/** Splits text into runs of one script (null = Latin and everything the main font draws). */
export function splitRuns(text: string): { text: string; script: string | null }[] {
  const runs: { text: string; script: string | null }[] = [];
  for (const ch of text) {
    const last = runs[runs.length - 1];
    const script = NEUTRAL.test(ch) ? (last?.script ?? null) : scriptOf(ch);
    if (last && last.script === script) last.text += ch;
    else runs.push({ text: ch, script });
  }
  return runs;
}

/** Script fonts next to the main font (e.g. .../noto/NotoSansTamil-Regular.ttf), when installed. */
export function findScriptFonts(regularFont: string): Map<string, { regular: string; bold: string }> {
  const found = new Map<string, { regular: string; bold: string }>();
  if (!regularFont.includes('/') && !regularFont.includes('\\')) return found; // a built-in font
  const dir = path.dirname(regularFont);
  for (const { name } of SCRIPTS) {
    const regular = path.join(dir, `NotoSans${name}-Regular.ttf`);
    if (!existsSync(regular)) continue;
    const bold = path.join(dir, `NotoSans${name}-Bold.ttf`);
    found.set(name, { regular, bold: existsSync(bold) ? bold : regular });
  }
  return found;
}
