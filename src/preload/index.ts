import { contextBridge, ipcRenderer } from 'electron';

// Unica superficie esposta all'interfaccia: chiamate all'elenco chiuso di metodi e ascolto degli eventi dell'app.
contextBridge.exposeInMainWorld('cca', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('cca:call', method, args),
  on: (cb: (name: string, data: unknown) => void) => {
    const listener = (_e: unknown, name: string, data: unknown) => cb(name, data);
    ipcRenderer.on('cca:event', listener);
    return () => ipcRenderer.removeListener('cca:event', listener);
  },
});
