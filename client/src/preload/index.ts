import { contextBridge, ipcRenderer } from 'electron';
import type { AppStatePayload, NavigateEventPayload, TraceDeskApi } from '../core/types.js';

const api: TraceDeskApi = Object.freeze({
  getState: () => ipcRenderer.invoke('tracedesk:getState'),
  onStateUpdated: (listener: (state: AppStatePayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: AppStatePayload) => listener(state);
    ipcRenderer.on('tracedesk:stateUpdated', handler);
    return () => ipcRenderer.removeListener('tracedesk:stateUpdated', handler);
  },
  onNavigate: (listener: (payload: NavigateEventPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: NavigateEventPayload) => listener(payload);
    ipcRenderer.on('tracedesk:navigate', handler);
    return () => ipcRenderer.removeListener('tracedesk:navigate', handler);
  },

  pickFolderForPreview: () => ipcRenderer.invoke('tracedesk:pickFolderForPreview'),
  previewProjectScope: (workspaceId) => ipcRenderer.invoke('tracedesk:previewProjectScope', workspaceId),
  addProject: (input) => ipcRenderer.invoke('tracedesk:addProject', input),
  updateProjectScope: (input) => ipcRenderer.invoke('tracedesk:updateProjectScope', input),
  renameWorkspace: (workspaceId, label) => ipcRenderer.invoke('tracedesk:renameWorkspace', workspaceId, label),
  pinWorkspace: (workspaceId, pinned) => ipcRenderer.invoke('tracedesk:pinWorkspace', workspaceId, pinned),
  setPaused: (workspaceId, paused) => ipcRenderer.invoke('tracedesk:setPaused', workspaceId, paused),
  removeWorkspace: (workspaceId) => ipcRenderer.invoke('tracedesk:removeWorkspace', workspaceId),
  reconcileNow: (workspaceId) => ipcRenderer.invoke('tracedesk:reconcileNow', workspaceId),
  reconcileAll: () => ipcRenderer.invoke('tracedesk:reconcileAll'),

  listSnapshots: (workspaceId) => ipcRenderer.invoke('tracedesk:listSnapshots', workspaceId),
  pruneSnapshots: (workspaceId, keepLatest) =>
    ipcRenderer.invoke('tracedesk:pruneSnapshots', workspaceId, keepLatest),
  listChecks: (workspaceId) => ipcRenderer.invoke('tracedesk:listChecks', workspaceId),
  diffSnapshots: (input) => ipcRenderer.invoke('tracedesk:diffSnapshots', input),
  getDecisionFileReview: (input) => ipcRenderer.invoke('tracedesk:getDecisionFileReview', input),
  getEvidence: (input) => ipcRenderer.invoke('tracedesk:getEvidence', input),
  getRepoGitOverview: (workspaceId, commitLimit) =>
    ipcRenderer.invoke('tracedesk:getRepoGitOverview', workspaceId, commitLimit),
  getCommitDiff: (workspaceId, oid) => ipcRenderer.invoke('tracedesk:getCommitDiff', workspaceId, oid),
  getDirtyFileDiff: (workspaceId, relativePath) =>
    ipcRenderer.invoke('tracedesk:getDirtyFileDiff', workspaceId, relativePath),
  searchGlobal: (query, limit) => ipcRenderer.invoke('tracedesk:searchGlobal', query, limit),

  listTasks: (workspaceId) => ipcRenderer.invoke('tracedesk:listTasks', workspaceId),
  createTask: (input) => ipcRenderer.invoke('tracedesk:createTask', input),
  updateTask: (input) => ipcRenderer.invoke('tracedesk:updateTask', input),
  deleteTask: (workspaceId, taskId) => ipcRenderer.invoke('tracedesk:deleteTask', workspaceId, taskId),
  importChecklistTasks: (input) => ipcRenderer.invoke('tracedesk:importChecklistTasks', input),

  listDecisions: (workspaceId) => ipcRenderer.invoke('tracedesk:listDecisions', workspaceId),
  createDecision: (input) => ipcRenderer.invoke('tracedesk:createDecision', input),
  updateDecision: (input) => ipcRenderer.invoke('tracedesk:updateDecision', input),
  deleteDecision: (workspaceId, decisionId) => ipcRenderer.invoke('tracedesk:deleteDecision', workspaceId, decisionId),

  listRuns: (workspaceId) => ipcRenderer.invoke('tracedesk:listRuns', workspaceId),
  listRunLinkRepairs: (workspaceId) => ipcRenderer.invoke('tracedesk:listRunLinkRepairs', workspaceId),
  listLegacyArchive: (workspaceId) => ipcRenderer.invoke('tracedesk:listLegacyArchive', workspaceId),
  createRun: (input) => ipcRenderer.invoke('tracedesk:createRun', input),
  updateRun: (input) => ipcRenderer.invoke('tracedesk:updateRun', input),
  markRunResolved: (input) => ipcRenderer.invoke('tracedesk:markRunResolved', input),
  deleteRun: (workspaceId, runId) => ipcRenderer.invoke('tracedesk:deleteRun', workspaceId, runId),

  buildHandoffBrief: (workspaceId, options) => ipcRenderer.invoke('tracedesk:buildHandoffBrief', workspaceId, options),
  buildGlobalHandoffDigest: (options) => ipcRenderer.invoke('tracedesk:buildGlobalHandoffDigest', options),

  updatePreferences: (patch) => ipcRenderer.invoke('tracedesk:updatePreferences', patch),
  createBackup: () => ipcRenderer.invoke('tracedesk:createBackup'),
  listBackups: () => ipcRenderer.invoke('tracedesk:listBackups'),
  deleteBackup: (backupFileName) => ipcRenderer.invoke('tracedesk:deleteBackup', backupFileName),
  openBackupDir: () => ipcRenderer.invoke('tracedesk:openBackupDir'),
  restoreManagedBackup: (backupFileName) => ipcRenderer.invoke('tracedesk:restoreManagedBackup', backupFileName),
  pickAndRestoreBackup: () => ipcRenderer.invoke('tracedesk:pickAndRestoreBackup'),
  restartWorker: () => ipcRenderer.invoke('tracedesk:restartWorker'),

  copyText: (text) => ipcRenderer.invoke('tracedesk:copyText', text),
  openInExplorer: (input) => ipcRenderer.invoke('tracedesk:openInExplorer', input),
  exportMarkdown: (input) => ipcRenderer.invoke('tracedesk:exportMarkdown', input),
});

contextBridge.exposeInMainWorld('tracedesk', api);
