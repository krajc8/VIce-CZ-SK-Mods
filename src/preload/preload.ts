import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AppUpdate, ModsApi, Progress } from '../shared/types';

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, v: T): void => cb(v);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: ModsApi = {
  appInfo: () => ipcRenderer.invoke('app:info'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (s) => ipcRenderer.invoke('settings:save', s),
  pickFolder: (title, current) => ipcRenderer.invoke('dialog:folder', title, current),
  ports: () => ipcRenderer.invoke('ports:list'),
  catalog: (force) => ipcRenderer.invoke('catalog:get', force),
  installed: () => ipcRenderer.invoke('mods:installed'),
  planInstall: (modId, taskId) => ipcRenderer.invoke('mods:plan', modId, taskId),
  applyPlan: (planId) => ipcRenderer.invoke('mods:apply', planId),
  cancelPlan: (planId) => ipcRenderer.invoke('mods:cancel', planId),
  uninstall: (modId, port) => ipcRenderer.invoke('mods:uninstall', modId, port),
  checkDeps: (modId, port) => ipcRenderer.invoke('mods:deps', modId, port),
  fixDeps: (modId, port, taskId) => ipcRenderer.invoke('mods:fixDeps', modId, port, taskId),
  czechInfo: (force) => ipcRenderer.invoke('czech:info', force),
  czechStates: () => ipcRenderer.invoke('czech:states'),
  installCzech: (port, taskId) => ipcRenderer.invoke('czech:install', port, taskId),
  disableCzech: (port) => ipcRenderer.invoke('czech:disable', port),
  appUpdate: () => ipcRenderer.invoke('update:get'),
  checkAppUpdate: () => ipcRenderer.invoke('update:check'),
  installAppUpdate: () => ipcRenderer.invoke('update:install'),
  onAppUpdate: (cb) => subscribe<AppUpdate>('app-update', cb),
  onProgress: (cb) => subscribe<Progress>('progress', cb),
  onNotice: (cb) => subscribe<string>('notice', cb),
  openFolder: (dir) => ipcRenderer.invoke('shell:folder', dir),
  openUrl: (url) => ipcRenderer.invoke('shell:url', url),
  runTool: (modId) => ipcRenderer.invoke('mods:run', modId),
};

contextBridge.exposeInMainWorld('api', api);
