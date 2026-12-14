# NexTicket for Windows (Module 22)

`NexTicket-Setup.exe` installs NexTicket as a Windows application (Windows 10 and 11). It is a locked-down window onto the central NexTicket server. It never connects to MySQL or to Outlook itself, and nothing has to be started by hand: the installed app is all a user needs.

## Using it

1. Run `NexTicket-Setup.exe`. It is a wizard: choose the folder; it creates Start Menu and desktop shortcuts. It installs per user and needs no administrator rights.
2. On first start, enter the server address, e.g. `https://desk.example.com`. The app checks a NexTicket server answers there before saving it.
3. Sign in. The sign-in is remembered between restarts until you sign out, the session ends (30 days at most), or an administrator ends it.

| Menu | |
|---|---|
| File → Server settings… | Change the server (the remembered sign-in is forgotten when the server changes) |
| File → Start NexTicket when I sign in to Windows | Starts minimised at Windows sign-in |
| File → Reload (F5) | |
| Help → Open log folder | `%APPDATA%\NexTicket\logs` |

## What it does

| Requirement | How |
|---|---|
| Windows 10 / 11, icon, desktop and Start Menu shortcuts, installation wizard | NSIS installer built by electron-builder (`oneClick: false`, per user, folder can be changed) |
| Persistent settings | `%APPDATA%\NexTicket\settings.json`: server address, start at sign-in, window position |
| Secure credential storage | The refresh token is encrypted with Windows DPAPI (Electron `safeStorage`) in `%APPDATA%\NexTicket\session.bin`. It is only readable by the same Windows user, and only handed to pages of the configured server. No passwords are stored |
| Application logging | Daily files in `%APPDATA%\NexTicket\logs`, 14 days kept, tokens removed from every line |
| Automatic start-up option | File menu; registers a Windows login item with `--hidden` |
| Graceful shutdown | Window position saved, the exit logged. The server ends nothing abruptly: sessions stay valid |
| Update-ready | `electron-updater` checks `https://SERVER/desktop/latest.yml` at start and offers new versions (see `docs/DEPLOYMENT.md`) |
| API reconnection | If the server can't be reached, an offline screen appears and the app retries every 15 seconds (and on "Try again"). The web app inside keeps the session through short network drops |

## Security

- **Sandboxed renderer:** context isolation, no Node.js in pages, no `<webview>`. Developer tools are off in installed builds.
- **Navigation is locked to the server's address.** Other web and mail links open in the user's browser or mail program; anything else (`file:`, `javascript:`, custom protocols) is refused.
- **The preload bridge exposes only:** reading and writing the stored sign-in (checked in the main process to come from the server's own pages), app info, and the setup page's "save server" (only from the app's local page).
- **Camera, microphone, location and notification prompts** are refused.
- **The server address must be HTTPS.** Plain HTTP is accepted only for `localhost`, for testing.

## Building

```powershell
cd apps\desktop
npm install
npm test               # unit tests of the navigation lock, address checks, settings and log redaction
npm run dist           # release\NexTicket-Setup.exe
```

**Code signing:** the installer is not signed yet, so Windows SmartScreen will warn ("Windows protected your PC") until it is. To sign it, provide a code-signing certificate and set `CSC_LINK` and `CSC_KEY_PASSWORD` (or use Azure Trusted Signing) before `npm run dist`.

## Checking an installation

```powershell
.\scripts\verify-install.ps1 -Server https://desk.example.com
```

Installs silently for the current user, then checks:
- the program files;
- the desktop and Start Menu shortcuts;
- the entry in Windows' installed apps;
- that the installed app reaches the server.

## Smoke test

```powershell
release\win-unpacked\NexTicket.exe --smoke-test=https://desk.example.com
```

The smoke test:
- starts the app with a throwaway profile;
- loads the server and checks the NexTicket page and the desktop bridge;
- prints a JSON result and exits with 0 or 1.

With `NEXTICKET_SMOKE_USER` and `NEXTICKET_SMOKE_PASSWORD` set (a test account), it also signs in through the form and checks two things:
- the sign-in is stored encrypted;
- it survives a reload.

## Not included

**Local Outlook (COM).** The spec allows Outlook COM "only for supported local desktop scenarios". Every mailbox here is Microsoft 365, which the server reads through Microsoft Graph, so the desktop app doesn't touch Outlook: Graph needs no Outlook installed and works when every PC is off. If on-premises Exchange or PST-only mailboxes ever need to be read, that would be a separate, opt-in desktop component.
