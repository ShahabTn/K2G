'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => async (argument) => {
  const result = await ipcRenderer.invoke(channel, argument);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

contextBridge.exposeInMainWorld('k2g', {
  state: call('state:get'),
  connectKDrive: call('kdrive:connect'),
  connectGoogle: call('google:connect'),
  connectOneDrive: call('onedrive:connect'),
  cancelGoogle: call('google:cancel'),
  disconnect: call('disconnect'),
  browse: call('browse'),
  newFolder: call('google:newFolder'),
  saveJob: call('job:save'),
  start: call('run:start'),
  cancel: call('run:cancel'),
  openLogs: call('logs:open'),
  openLink: call('link:open'),
  onEvent: (listener) => ipcRenderer.on('run:event', (_event, data) => listener(data)),
});
