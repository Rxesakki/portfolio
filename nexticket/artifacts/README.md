# artifacts/ — generated outputs

Everything in this folder is **generated** by the commands below and is **not committed to git**
(only this README is). Delete any of it at any time; run the command again to recreate it.

| Folder | Created by | What it holds |
|---|---|---|
| `test-results/<date-time>/` | `npm run test:all` | One log per test suite (`shared.log`, `server.log`, `web.log`, `windows.log`) and `summary.md` |
| `test-results/LATEST.md` | `npm run test:all` | Copy of the most recent summary: open this first |
| `demo/logs/` | `npm run demo` | `api.log` (API and background workers), `web.log` (Vite), `m365.log` (simulated Microsoft 365). Replaced on every demo start |
| `demo/screenshots/` | `npm run demo:screenshots` | 19 screenshots of the running demo (`01-sign-in.png` … `19-forgot-password.png`) |
| `demo/reports/` | `npm run artifacts` (demo running) | The demo's monthly report and a 30-day analytics export, each as PDF and Excel |
| `release/` | `npm run artifacts` | `nexticket-<version>-<commit>.tar.gz`: the committed project, ready to upload to the server (GETTING_STARTED step M) |
| `windows/` | `npm run artifacts` (after `npm run dist` in `apps/desktop`) | `NexTicket-Setup.exe`, `NexTicket-Setup.exe.blockmap`, `latest.yml`: the three files to publish for Windows app updates |

Related, also generated but kept elsewhere:

- `.local/` (not committed): this PC's private settings: the test database password (`dev.env`), MySQL's CA certificate and the demo's database state and passwords (`demo/`).
- `docs/images/demo/` (committed): the screenshots used by `docs/DEMO.md`, refreshed with `npm run demo:screenshots -- --docs`.
- `apps/desktop/release/` (not committed): electron-builder's own output folder.

No passwords, tokens or keys are written into this folder. The demo logs come from the API's
logger, which redacts secrets.
