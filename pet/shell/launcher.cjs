// Launcher window (Electron): a normal framed window that shows the local launcher page from launcher-app.mjs.
const { app, BrowserWindow, shell } = require('electron');
const path = require('node:path');

const PAGE_URL = process.env.CL_LAUNCHER_URL || '';
let pageOrigin = '';
try { pageOrigin = new URL(PAGE_URL).origin; } catch { /* checked below */ }

app.setPath('userData', process.env.CL_LAUNCHER_DATA || path.join(__dirname, '..', 'electron-data', 'launcher'));

if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(pageOrigin) || !app.requestSingleInstanceLock()) {
    app.quit();
} else {
    let win = null;
    app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
    app.whenReady().then(() => {
        win = new BrowserWindow({
            width: 1000, height: 680, minWidth: 760, minHeight: 540,
            title: 'CharacterLife · 角色伴侣', backgroundColor: '#fbf4e4', autoHideMenuBar: true,
            icon: path.join(__dirname, '..', 'assets', 'jingjing-avatar.png'),
            webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
        });
        win.removeMenu();
        // Stay on our own page; external links (e.g. the Workshop page) are opened by the server, not here.
        win.webContents.on('will-navigate', (event, url) => {
            if (!url.startsWith(pageOrigin + '/')) event.preventDefault();
        });
        win.webContents.setWindowOpenHandler(({ url }) => {
            const link = new URL(url);
            if (link.protocol === 'https:' || (link.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(link.hostname))) {
                void shell.openExternal(link.href);
            }
            return { action: 'deny' };
        });
        win.loadURL(PAGE_URL);
        win.on('closed', () => { win = null; app.quit(); });
    });
    app.on('window-all-closed', () => app.quit());
}
