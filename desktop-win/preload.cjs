const { ipcRenderer } = require('electron');

// Keep parity with macOS desktopBridge.ts (not setting tynk-desktop traffic-light padding on Windows)
window.__TYNK_VERSION__ = ipcRenderer.sendSync('tynk:get-version') || '2.5.0';
window.__TYNK_PLATFORM__ = 'win32';

const post = (message) => {
  ipcRenderer.send('tynk:native-message', message);
};

window.webkit = window.webkit || {};
window.webkit.messageHandlers = window.webkit.messageHandlers || {};
window.webkit.messageHandlers.tynk = {
  postMessage: post,
};
