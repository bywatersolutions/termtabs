# TermTabs

A real local terminal in a browser tab, for Firefox and Chromium-based browsers on macOS and Linux.

Each tab runs [xterm.js](https://xtermjs.org/) and talks to a small Python program, the host, over the
browser's [native messaging](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging).
The host runs your login shell on a pseudo-terminal, so everything works as it does in a terminal app:
vim, tmux, htop, colors, mouse support and resizing.

## Features

- A new terminal tab from the toolbar button or a keyboard shortcut (Cmd+Option+T in Firefox on macOS,
  Alt+Shift+T elsewhere)
- New tabs open in the directory of the terminal you opened them from
- Optional tmux sessions that survive closing the tab or quitting the browser
- Asks before closing a tab that is running a command
- The tab's icon shows when a command is running, and when one finished while you were looking elsewhere
- A desktop notification when a long command finishes while its tab is out of view; click it to go back to
  the tab
- Find in the scrollback (Cmd+F on macOS, Ctrl+Shift+F elsewhere)
- Cmd+click (Ctrl+click off macOS) opens links
- Selecting text with the mouse copies it
- Programs that support the kitty keyboard protocol, such as Claude Code, can tell Shift+Enter from Enter
- Press Enter after the shell exits to start a new one
- Settings for font, size, theme (dark, light or follow the system), scrollback and Option as Meta
- Flow control, so a command that floods output can't freeze the tab

## Requirements

- macOS or Linux
- Python 3.9 or newer at `/usr/bin/python3`. On macOS that comes with the Command Line Tools
  (`xcode-select --install`).
- Firefox 142 or newer, or Chrome, Chromium or Brave
- Node.js and npm, only to run the extension from source
- tmux, only for tmux sessions

## Install

TermTabs has two parts: the browser extension, and the host, a small Python program the extension starts to
run your shell. The host and the Chrome extension come from the
[latest release](https://github.com/bywatersolutions/termtabs/releases/latest), and the Firefox extension from
Firefox Add-ons.

### 1. The host

Download the release's source code archive and unpack it, or clone the repository, then run the installer
from that folder:

```sh
git clone https://github.com/bywatersolutions/termtabs.git
cd termtabs
./install.sh     # registers the host with Firefox, Chrome, Chromium and Brave
```

`install.sh` writes a small manifest that tells each browser where the host lives, so keep the folder where
it is. Rerun it if you move the folder, and again after installing a new browser.

### 2. The extension

- **Firefox:** install TermTabs from [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/termtabs/),
  which keeps it up to date. An update waits until Firefox restarts, so it never closes open terminals.
- **Chrome, Chromium and Brave:** download `termtabs-chrome-<version>.zip` from the release and unzip it
  somewhere it can stay. Open `chrome://extensions` (or `brave://extensions`), turn on *Developer mode*,
  choose *Load unpacked* and pick the unzipped folder. The manifest's `key` keeps the extension ID fixed at
  `bbcnjlhfcooaheameeeielbgodgdokbb`, which is the ID `install.sh` allows to start the host.

### From source

Running the extension from a clone needs Node.js and npm to fetch xterm.js:

```sh
npm install      # fetches xterm.js into extension/vendor
```

- **Firefox:** `npm run start:firefox` starts Firefox with a throwaway profile, loads the extension and
  opens a terminal tab. To load it into your own profile until Firefox restarts, open
  `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on* and pick `extension/manifest.json`.
- **Chrome, Chromium and Brave:** *Load unpacked* as above, picking the `extension` folder.

### Linux notes

The host and installer are tested on Debian 12. Browsers on Linux haven't been tested yet, so reports are
welcome. Browsers installed as Snap or Flatpak packages run sandboxed and may not be allowed to start native
messaging hosts; a browser from your distribution's packages or the vendor's own package works best.

## Use

| Action | macOS | Linux |
|---|---|---|
| New terminal tab | Cmd+Option+T (Firefox), Option+Shift+T (Chromium) | Alt+Shift+T |
| Find in scrollback | Cmd+F | Ctrl+Shift+F |
| Open a link | Cmd+click | Ctrl+click |
| Select in a program that uses the mouse | Option+drag | Shift+drag |
| Restart after exit | Enter | Enter |

Change the new tab shortcut with the *Change shortcut* button in the settings, or in `about:addons`
(gear menu, *Manage Extension Shortcuts*) or `chrome://extensions/shortcuts`. Chromium refuses Command+Option
in an extension's manifest, so Chromium browsers on macOS start with Option+Shift+T.

The browser keeps its own shortcuts such as Cmd+W, Cmd+T and Cmd+N. Ctrl combinations reach the shell, so
readline, vim and tmux keys work as usual.

## Settings

Open them from the extension's entry in `about:addons` or `chrome://extensions`. Changes apply to open
terminals right away.

- **Font, font size, theme and scrollback lines**
- **Use Option as Meta on macOS:** lets readline's Option+B and Option+F move by word, at the cost of typing
  characters such as é with Option
- **Ask before closing a tab that is running a command:** on by default
- **Open new terminal tabs in the current terminal's directory:** on by default
- **Copy text when it is selected with the mouse:** on by default
- **Notify when a long command finishes while its tab is out of view:** on by default, for commands that ran
  at least 10 seconds (also a setting). "Out of view" means another tab is in front or the browser window
  isn't focused. tmux tabs get no status or notifications, because the command runs inside tmux where
  TermTabs can't see it.
- **Run new terminal tabs inside tmux:** off by default, see below

## tmux sessions

With *Run new terminal tabs inside tmux* on, each new tab attaches to its own tmux session named
`termtabs-...`, and the name is kept in the tab's address. Closing the tab or quitting the browser only
detaches. Reopening the closed tab, or restoring the browser session, reattaches to the same session with
everything still running. The settings page lists running TermTabs sessions with buttons to attach to
or kill each one.

TermTabs uses your normal tmux and its configuration. Detaching with your tmux prefix and `d` ends the
tab's connection; press Enter to reattach.

## Security

- The host runs commands as you, so only install TermTabs from a source you trust.
- Only this extension can start the host: Firefox checks the add-on ID and Chromium browsers check the
  extension ID listed in the host manifest. The host never listens on a network port.
- Web pages can't open or embed the terminal page, because the extension doesn't expose it to websites.
- The host checks tmux session names against `termtabs-` followed by letters and digits, and passes them to
  tmux as separate arguments, never through a shell.

## Development

```sh
npm test                  # host tests over the native messaging protocol (tmux tests skip without tmux)
npm run test:e2e          # browser tests in Brave, Chromium or Chrome for Testing (set BROWSER)
npm run test:e2e:firefox  # browser smoke tests in Firefox (set FIREFOX)
npm run lint              # web-ext lint
npm run build             # zip the extension into web-ext-artifacts/
```

The browser tests drive real tabs with trusted keyboard and mouse input and need `./install.sh` to have
been run. Branded Chrome ignores `--load-extension`, so `test:e2e` needs Brave, Chromium or Chrome for
Testing. After editing `extension/icons/icon.svg`, run `scripts/render-icons.sh` (needs `rsvg-convert`) to
regenerate the PNG icons.

## Uninstall

Remove the extension from the browser, then remove the host manifests:

```sh
./install.sh --uninstall
```

## License

Copyright 2026 ByWater Solutions. GPL-3.0-or-later, see [LICENSE](LICENSE). Bundles xterm.js and its
addons, which are MIT licensed.
