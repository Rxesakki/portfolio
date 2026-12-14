import { contextBridge, ipcRenderer } from 'electron';

/**
 * The only things web pages can ask of the desktop app. The main process checks every request:
 * the stored sign-in is served only to pages of the configured server, and only the app's own
 * setup page may change the server address.
 */
contextBridge.exposeInMainWorld('nexticketDesktop', {
  platform: 'windows',
  secureStore: {
    getRefreshToken: (): Promise<string | null> => ipcRenderer.invoke('desktop:get-refresh'),
    setRefreshToken: (token: string | null): Promise<boolean> => ipcRenderer.invoke('desktop:set-refresh', token),
  },
  info: (): Promise<{ version: string; serverUrl: string | null; startAtLogin: boolean }> => ipcRenderer.invoke('desktop:info'),
  saveServer: (url: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('desktop:save-server', url),
  retry: (): Promise<void> => ipcRenderer.invoke('desktop:retry'),
});
