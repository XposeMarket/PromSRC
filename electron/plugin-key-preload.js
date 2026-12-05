'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('pluginKey',{save:values=>ipcRenderer.invoke('plugin-key:finish',values),cancel:()=>ipcRenderer.invoke('plugin-key:finish',null)});
