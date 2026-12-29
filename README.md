# Panecake

**Panes for your Claude Code chats.** A macOS desktop app around the real Claude
Code CLI: every chat you've had in a sidebar, several chats side by side in a
grid, and terminals next to them.

> **Unofficial.** Panecake is a community project. It is not made by, affiliated
> with or endorsed by Anthropic.

![Panecake with three chats in a grid](docs/screenshot.png)



https://github.com/user-attachments/assets/26cd6efd-a783-47e1-b60a-485b16eb788c



## Why I needed it

Claude Code in a terminal is fast and light, but once you run many chats across projects, terminal tabs stop scaling. You can't easily see which chats are working, finished or waiting on you, or where last week's chat lives, and a closed chat has to be found again with /resume. IDEs and the Claude desktop app solve that, but bring far more than I needed, and in my use the desktop app's chats started with more of the context window already used than the plain CLI.

Panecake adds only the missing layer around the plain CLI: a sidebar, a grid, status and search. It adds nothing to your chats. Each one gets exactly the context Claude Code itself loads.

## Why it is built this way

Each chat is the unmodified `claude` binary running in an embedded terminal. Panecake
does not reimplement the chat UI, so everything Claude Code does still works:
slash commands, `/config`, pickers, permission prompts, the status line and your
settings. When Claude Code updates, Panecake gets the update for free.

## Features

- **Every chat in one sidebar.** Grouped by project and sorted by recent activity
  or by date created, with Claude Code's own automatic titles. Rename or hide
  chats without touching Claude Code's files.
- **Codex and Freehand chats too.** When the `codex` or `freehand` CLI is
  installed, pills at the top of the sidebar switch between Claude, Codex and
  Freehand chats. Each runs its own real CLI, and chats from different ones can
  sit side by side in the grid.
- **Freehand on your phone.** See the Freehand chats open in Panecake from your
  phone and keep working in them: send messages, answer questions, stop a turn.
  See [Freehand on your phone](#freehand-on-your-phone).
- **Pinned chats.** Right-click a chat and choose Pin to top. Pinned chats stay
  above the projects; drag them into the order you want.
- **Live status.** A spinner means a chat is working; an amber dot means it is
  waiting on you, for example at a permission prompt.
- **Sounds.** A short sound plays when a chat's turn ends, different for Claude,
  Codex and Freehand. A turn that failed or was interrupted sounds different, and
  so does Claude waiting on you. Turn them off in Settings.
- **Search (⌘K).** Searches titles and the text inside chats. Open any result to
  resume it where it left off.
- **Grid.** Drag chats from the sidebar onto any edge of a pane to split it.
- **Tabs (⌘T).** Drag a chat, terminal or pane to the top of the grid to start a
  new tab, or onto a tab to add it there. Hold over a tab to open it and place the
  item exactly. Drop a tab on the middle of another tab to merge their grids.
  Clicking a chat in the sidebar goes to the tab that shows it, or
  opens it in a new tab. Closing a tab leaves its chats running; stopping a chat
  closes its tab. Right-click a tab to close it, the other tabs, or all of them.
- **Terminals (⌘J).** A shell in the active chat's folder. Running programs get a
  green dot in the sidebar.
- **Paste files.** Copy files in Finder and paste them into a chat or terminal
  with ⌘V to get their paths. Claude Code attaches images as usual.
- **⌘-click.** Paths and links in any terminal: folders and files show in Finder
  (nothing is launched), web links open in the browser, and `.md` files open in a
  sanitized preview pane.
- **Find (⌘F).** In terminals, chats and Markdown previews.
- **Light or dark.** Choose either, or follow macOS. Chats use the matching
  Claude Code theme without changing your Claude Code settings.
- **Separate text sizes** for the interface and for terminals.
- **Keyboards beyond US layouts.** Option types characters such as `@` and `#` by
  default; a setting makes it act as Alt instead.

## Requirements

- macOS
- [Claude Code](https://code.claude.com/docs) installed and signed in
- Node.js 20.11 or newer
- Xcode Command Line Tools (`xcode-select --install`), to build the native window

## Install

```sh
git clone https://github.com/saidbilal/panecake.git
cd panecake
npm run build
```

This installs dependencies and builds `~/Applications/Panecake.app`. The app
runs the server from this folder, so keep the folder where it is; if you move it,
run `npm run build` again. macOS may ask whether Terminal can modify apps.

To run only the server and use your browser instead, run `npm start` and open the
URL it prints.

## Updating

When a new release is out, an **Update** button appears at the bottom of the
sidebar. It opens a terminal in Panecake's folder with the update command typed
in; press Return, then quit and reopen Panecake. The first launch of a new
version shows what changed, and Settings can show it again. To update by hand:

```sh
cd panecake
git pull
npm run build
```

The build step only rebuilds the app when its native part changed. Most
updates skip it, so macOS does not ask for permissions again.

Versions before 0.2.0 have no Update button, so update those by hand once.
Watch the repository's releases on GitHub to hear about new versions.

## Freehand on your phone

Claude Code can be followed from a phone with its own Remote Control. Freehand has
no such feature, so Panecake adds one for the Freehand chats it runs. It is off
until you turn it on.

1. Install [Tailscale](https://tailscale.com/download) on the Mac and on the phone,
   signed in to the same account. It is a private network between your devices.
2. In Panecake, open Settings, then **Freehand on your phone**, and turn it on.
3. Scan the code with the phone's camera.

The phone lists the Freehand chats that are open in Panecake. A chat you open there
is drawn at the phone's size; on the Mac it is marked "On your phone", with a button
to take it back. The Mac has to be awake with Panecake open.

Panecake still accepts connections only from the Mac itself; Tailscale carries them
to your devices and nothing is put on the public internet. Freehand runs commands
without asking, so anyone with both the link and access to your Tailscale network
can run commands on the Mac. **New link** in the same window makes the old one stop
working.

## Shortcuts

| Keys | Action |
| --- | --- |
| ⌘N | New chat |
| ⌘J | New terminal in the active folder |
| ⌘K | Search chats |
| ⌘F | Find in the active pane |
| ⌘B | Show or hide the sidebar |
| ⌘⌥↑ / ⌘⌥↓ | Previous or next chat in the sidebar |
| ⌘⌥← / ⌘⌥→ | Move between panes |
| ⌘T | New tab |
| ⌘1–⌘9, ⌘⇧[ / ⌘⇧] | Switch tabs |
| ⌘[ / ⌘] | Back or forward through what you opened |
| ⌘-click | Open a path or link from a terminal |

## Privacy and security

- **Read-only on Claude Code's data.** Panecake reads `~/.claude` (and Claude
  Desktop's session list, if present) but never writes to them. The same goes
  for `~/.codex` and `~/.freehand` when those CLIs are installed. Renames, hidden
  chats and preferences live in `~/Library/Application Support/Panecake/`.
- **Local only.** The server listens on `127.0.0.1`, requires a token created at
  each launch, and checks the Host and WebSocket Origin headers, because it can type
  into shells.
- **One outside request: the update check.** At launch and twice a day, Panecake
  asks GitHub for its newest release number. Nothing about you or your chats is
  sent. Turn it off in Settings.
- **Clicks never launch anything.** ⌘-click on a file selects it in Finder instead
  of opening it, including app bundles.
- **No network requests from previews.** Markdown is sanitized with DOMPurify, and
  remote images are shown as links.

## How it works

| Part | Job |
| --- | --- |
| `server.mjs` | Indexes Claude Code's transcripts, runs `claude` and shells in pseudo-terminals (node-pty), serves the UI |
| `public/` | Sidebar, grid and xterm.js terminals, with no framework |
| `mac/main.swift` | Native window (WKWebView); starts and stops the server |

`CLAUDE.md` explains the design decisions and the behavior that looks odd but is
deliberate. This project was built with Claude Code, and that file is what keeps
its sessions on track.

## Contributing

This is a hobby project maintained by one person. Bug reports and ideas are
welcome as issues. Pull requests are welcome too, though I may not be able to
review every one quickly. If you change dependencies, run `npm audit`: the
Markdown sanitizer is a security boundary.

## License

[MIT](LICENSE)
