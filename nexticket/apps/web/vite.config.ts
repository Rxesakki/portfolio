import { createHash } from 'node:crypto';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * Production builds get a strict Content-Security-Policy meta tag: scripts only from this
 * origin (plus the hash of the inline theme snippet), no plugins, no remote images, API calls
 * only to this origin. Inline styles stay allowed because the chart library sets them.
 * The dev server is left alone (Vite's hot reload needs inline scripts).
 */
function contentSecurityPolicy(): Plugin {
  return {
    name: 'nexticket-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const inline = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
      const hash = createHash('sha256').update(inline).digest('base64');
      const csp = [
        "default-src 'self'",
        `script-src 'self' 'sha256-${hash}'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "connect-src 'self'",
        "frame-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ');
      return html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), contentSecurityPolicy()],
  // Inline (empty) PostCSS config: stops Vite from picking up a postcss.config from a parent
  // folder (the repository root holds another project). Tailwind runs through its Vite plugin.
  css: { postcss: {} },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: process.env.NEXTICKET_API ?? 'http://127.0.0.1:4000', changeOrigin: false } },
  },
  build: { sourcemap: false, chunkSizeWarningLimit: 900 },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], setupFiles: ['src/test-setup.ts'] },
});
