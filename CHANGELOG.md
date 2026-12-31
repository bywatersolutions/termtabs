# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.1] - 2026-12-31

### Fixed

- Cmd shortcuts, such as Cmd+V to paste and Cmd+Option+T for a new terminal, work while Claude Code or another
  program that uses the kitty keyboard protocol is running

## [0.3.0] - 2026-12-22

### Added

- Cmd+K on macOS clears the screen and scrollback

## [0.2.0] - 2026-12-17

### Added

- Text selected with the mouse is copied to the clipboard, with a setting to turn that off
- Option+drag on macOS selects text in programs that use the mouse, such as vim with mouse support on
- Programs that ask for the kitty keyboard protocol, such as Claude Code, can tell Shift+Enter from Enter
- An update from Firefox Add-ons waits until Firefox restarts, so it no longer closes open terminals
- A setting to let programs, such as tmux or vim over ssh, copy to the clipboard with OSC 52
- Sessions left detached with nothing running end after 7 days, with a setting to change or turn that off

### Changed

- TermTabs is listed on Firefox Add-ons, which installs it and keeps it up to date
- Sessions no longer need tmux. A reattached session shows its recent output, so scrollback, Find and mouse
  selection work, and its tab shows running commands and sends notifications like any other. The setting
  is now *Keep new terminals running when their tabs close*, so turn it on again if you used tmux sessions;
  sessions started in tmux keep running there.
- Closing a session tab no longer asks first, since closing only detaches

## [0.1.0] - 2026-12-15

### Added

- A local terminal in a browser tab, running your login shell, for Firefox and Chromium-based browsers on
  macOS and Linux
- Toolbar button and keyboard shortcut for a new terminal tab (Cmd+Option+T in Firefox on macOS,
  Alt+Shift+T elsewhere)
- New terminal tabs open in the directory of the terminal they were opened from
- Optional tmux sessions that survive closing the tab or quitting the browser, with a list in the settings
  to attach to or kill them
- A prompt before closing a tab that is running a command
- The tab icon shows a running command, and a command that finished while you were looking elsewhere
- A desktop notification when a long command finishes while its tab is out of view
- Find in the scrollback
- Cmd+click or Ctrl+click opens links
- Press Enter to start a new shell after the old one exits
- Settings for font, font size, theme, scrollback and Option as Meta
- Flow control, so commands that flood output can't freeze the tab
- A clear message, with install steps, when the native host isn't installed
- `install.sh` for macOS and Linux, with `--uninstall`
