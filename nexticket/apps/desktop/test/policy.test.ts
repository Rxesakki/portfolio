import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DesktopLog } from '../src/log';
import { isServerPage, navigationDecision, normalizeServerUrl, parseSettings, redact } from '../src/policy';

describe('server address', () => {
  it('accepts an https origin, adds https:// when missing, and drops a trailing slash', () => {
    expect(normalizeServerUrl('desk.example.com')).toEqual({ ok: true, url: 'https://desk.example.com' });
    expect(normalizeServerUrl(' https://Desk.Example.com:8443/ ')).toEqual({ ok: true, url: 'https://desk.example.com:8443' });
    expect(normalizeServerUrl('http://localhost:5173')).toEqual({ ok: true, url: 'http://localhost:5173' });
  });
  it('refuses plain http to other machines, credentials, paths, odd schemes and nonsense', () => {
    for (const bad of ['http://desk.example.com', 'https://user:pw@desk.example.com', 'https://desk.example.com/app', 'https://desk.example.com/?x=1', 'file:///C:/x', 'javascript:alert(1)', '', 'https://']) {
      expect(normalizeServerUrl(bad).ok, bad).toBe(false);
    }
  });
});

describe('settings file', () => {
  it('reads valid settings and falls back safely on damage', () => {
    expect(parseSettings({ serverUrl: 'https://desk.example.com/', startAtLogin: true, bounds: { x: 10, y: 20, width: 1200, height: 800 } }))
      .toEqual({ serverUrl: 'https://desk.example.com', startAtLogin: true, bounds: { x: 10, y: 20, width: 1200, height: 800 } });
    expect(parseSettings({ serverUrl: 'http://evil.example', startAtLogin: 'yes', bounds: { width: 10, height: 10 } }))
      .toEqual({ serverUrl: null, startAtLogin: false, bounds: null });
    expect(parseSettings(null)).toEqual({ serverUrl: null, startAtLogin: false, bounds: null });
  });
});

describe('navigation lock', () => {
  const server = 'https://desk.example.com';
  it('keeps the server in the app, sends other links to the browser, refuses the rest', () => {
    expect(navigationDecision('https://desk.example.com/tickets/TKT-2026-000001', server)).toBe('allow');
    expect(navigationDecision('https://desk.example.com.evil.example/', server)).toBe('external');
    expect(navigationDecision('http://desk.example.com/', server)).toBe('external');
    expect(navigationDecision('mailto:it@example.com', server)).toBe('external');
    expect(navigationDecision('file:///C:/Windows/system32/calc.exe', server)).toBe('deny');
    expect(navigationDecision('javascript:alert(1)', server)).toBe('deny');
    expect(navigationDecision('ms-msdt:/id', server)).toBe('deny');
    expect(navigationDecision('not a url', server)).toBe('deny');
  });
  it('serves the stored sign-in only to pages of the configured server', () => {
    expect(isServerPage('https://desk.example.com/login', server)).toBe(true);
    expect(isServerPage('https://desk.example.com.evil.example/', server)).toBe(false);
    expect(isServerPage('file:///C:/app/pages/setup.html', server)).toBe(false);
    expect(isServerPage('https://desk.example.com/', null)).toBe(false);
    expect(isServerPage(undefined, server)).toBe(false);
  });
});

describe('desktop log', () => {
  it('writes daily files without tokens and removes files older than two weeks', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nexticket-desktop-log-'));
    writeFileSync(path.join(dir, 'nexticket-2020-01-01.log'), 'old');
    const log = new DesktopLog(dir);
    log.info('Loaded', { url: 'https://desk.example.com/reset-password#token=abcdefghijklmnopqrstuvwx', header: 'Bearer abc.def.ghi' });
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const text = readFileSync(path.join(dir, files[0]!), 'utf8');
    expect(text).toMatch(/INFO Loaded/);
    expect(text).not.toMatch(/abcdefghijklmnop|abc\.def\.ghi/);
    expect(redact('refreshToken: "xyzxyzxyzxyzxyzxyzxyz"')).not.toMatch(/xyzxyz/);
  });
});
