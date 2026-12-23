// Terminal palettes for each app theme, shared by the app (app.js) and the phone page
// (phone.js). Claude Code adds colors of its own, so the server starts chats with the
// matching Claude Code theme (see themeArgs in server.mjs).
// Dim is a lower-contrast dark: Claude Code's dark theme draws text in pure
// white whatever the palette says, so Dim chats use its ANSI-only theme, where
// text is brightWhite, the user's message box is brightBlack, the Claude
// orange is brightRed and selections are blue.
'use strict';
const TERM_THEMES = {
  dark: {
    background: '#1a1a1a', foreground: '#e2e2e0', cursor: '#e2e2e0', cursorAccent: '#1a1a1a',
    selectionBackground: '#4a5a78', selectionInactiveBackground: '#3a4252',
    black: '#2a2a2a', red: '#e5766e', green: '#8fc27e', yellow: '#dcb56a', blue: '#7aa7e8', magenta: '#c69ae0', cyan: '#6fc0c4', white: '#d6d6d2',
    brightBlack: '#6f6f6b', brightRed: '#f28b82', brightGreen: '#a8d695', brightYellow: '#ecc987', brightBlue: '#97bdf2', brightMagenta: '#d7b3ec', brightCyan: '#8bd4d7', brightWhite: '#f4f4f0',
  },
  dim: {
    background: '#1f1f1f', foreground: '#d6d6d2', cursor: '#d6d6d2', cursorAccent: '#1f1f1f',
    selectionBackground: '#3a4660', selectionInactiveBackground: '#33394a',
    black: '#282828', red: '#c96f68', green: '#7fa874', yellow: '#c4a265', blue: '#5f87c2', magenta: '#b08cc4', cyan: '#66a6a9', white: '#a9a9a4',
    brightBlack: '#4a4a47', brightRed: '#d98670', brightGreen: '#94bb86', brightYellow: '#d4b679', brightBlue: '#86a9db', brightMagenta: '#c4a2d6', brightCyan: '#7fbcbe', brightWhite: '#d6d6d2',
  },
  light: {
    background: '#faf9f6', foreground: '#1f1f1d', cursor: '#1f1f1d', cursorAccent: '#faf9f6',
    selectionBackground: '#c4d6f5', selectionInactiveBackground: '#dde4f0',
    black: '#1f1f1d', red: '#b93a31', green: '#2b7424', yellow: '#855b00', blue: '#2a63c4', magenta: '#8a3fb8', cyan: '#0f7177', white: '#8a8984',
    brightBlack: '#6b6a64', brightRed: '#bd4136', brightGreen: '#2e7827', brightYellow: '#855b00', brightBlue: '#2a63c4', brightMagenta: '#8a3fb8', brightCyan: '#0f7177', brightWhite: '#a3a29c',
  },
};
