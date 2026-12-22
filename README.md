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
- Optional sessions that keep running when the tab closes or the browser quits, and come back with their
  recent output
- Asks before closing a tab that is running a command
- The tab's icon shows when a command is running, and when one finished while you were looking elsewhere
- A desktop notification when a long command finishes while its tab is out of view; click it to go back to
  the tab
- Find in the scrollback (Cmd+F on macOS, Ctrl+Shift+F elsewhere)
- Clear the screen and scrollback with Cmd+K on macOS
- Cmd+click (Ctrl+click off macOS) opens links
- Selecting text with the mouse copies it
- Optionally, programs can set the clipboard with OSC 52, even over ssh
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
| Clear the screen and scrollback | Cmd+K | |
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
- **Let programs copy to the clipboard:** off by default. Programs such as tmux, or vim over ssh, can then set
  the clipboard with an OSC 52 sequence. So can any output, such as a file shown with `cat`, so turn it on only
  if you need it. Programs can never read the clipboard.
- **Notify when a long command finishes while its tab is out of view:** on by default, for commands that ran
  at least 10 seconds (also a setting). "Out of view" means another tab is in front or the browser window
  isn't focused.
- **Keep new terminals running when their tabs close:** off by default, see below
- **End sessions left detached and idle this many days:** 7 by default, 0 for never

## Sessions

With *Keep new terminals running when their tabs close* on, each new tab's shell runs in a session named
`termtabs-...`, and the name is kept in the tab's address. Closing the tab, quitting the browser or
updating TermTabs only detaches, and everything keeps running. Reopening the closed tab, restoring the
browser session, or *Attach* in the settings brings the session back with the last 2 MB of its output, so
scrollback and Find work as before, and full-screen programs such as vim redraw. The tab's icon,
notifications and new tabs opening in its directory work as in any tab. Closing a session tab never asks
first.

A session belongs to one tab at a time, so duplicating a session tab moves the session to the copy. A
session left detached with nothing running ends after the number of days in the settings. The settings page
lists running sessions with buttons to attach to or kill each one. Sessions don't survive a restart.

## Security

- The host runs commands as you, so only install TermTabs from a source you trust.
- Only this extension can start the host: Firefox checks the add-on ID and Chromium browsers check the
  extension ID listed in the host manifest. The host never listens on a network port.
- Web pages can't open or embed the terminal page, because the extension doesn't expose it to websites.
- Sessions listen on Unix sockets in `/tmp/termtabs-<your user id>`. The host refuses that folder unless it
  is a real folder that only you can use, and only accepts session names of `termtabs-` followed by letters
  and digits.

## Development

```sh
npm test                  # host tests over the native messaging protocol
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
