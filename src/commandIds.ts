/** Command ids shared by `package.json`, commands, and the status bar. */
export const COMMANDS = {
  explainFile: 'sidenote.explainFile',
  explainSelection: 'sidenote.explainSelection',
  updateSharedNotes: 'sidenote.updateSharedNotes',
  toggleSharedNotesOnSave: 'sidenote.toggleSharedNotesOnSave',
  setApiKey: 'sidenote.setApiKey',
  clearCache: 'sidenote.clearCache',
  explainBusy: 'sidenote.explainBusy',
  showLog: 'sidenote.showLog',
  openSettings: 'sidenote.openSettings',
} as const;
