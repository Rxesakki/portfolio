// Copies the local pages (first-run setup, offline) next to the compiled main process.
import { cpSync } from 'node:fs';
cpSync(new URL('../src/pages', import.meta.url), new URL('../dist/pages', import.meta.url), { recursive: true });
