const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tynkMuseLogin', {
  triggerImport: () => ipcRenderer.send('tynk:muse-login-action', { action: 'import' }),
  saveCookieOnly: () => ipcRenderer.send('tynk:muse-login-action', { action: 'save-unverified' }),
  copyCookie: () => ipcRenderer.invoke('tynk:muse-login-copy-cookie'),
  onState: (listener) => {
    const handler = (_event, state) => listener(state);
    ipcRenderer.on('tynk:muse-login-state', handler);
    return () => ipcRenderer.removeListener('tynk:muse-login-state', handler);
  },
});
