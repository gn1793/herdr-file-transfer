# Herdr MyFunction

[한국어](README.ko.md) · [Install](#install) · [Shortcuts](#shortcuts) · [Updates](#updates)

Move files over SSH and read AI conversations without leaving your terminal. Install either tool on its own or open both from Herdr. With the default Herdr prefix, press **Ctrl+B**, release it, then press **f** or **m**.

## File Transfer · Ctrl+B → f

Choose an SSH host, open the destination folder, and drag files between panes. Follow progress in the queue while you browse. The same transfer engine is available from the standalone `hft` command.

![Two-pane file browser showing a dataset upload to the example SSH host archive at 65% and a second, verified transfer](docs/hft-demo.png)

## Rich Viewer · Ctrl+B → m

Select an agent pane to open a read-only view of its conversation. Search earlier replies, expand tool calls, copy LaTeX, and follow new messages. Markdown, tables, and highlighted code stay in terminal text. Equations and images use terminal graphics.

![Read-only conversation comparing three fictional forecast models, with a collapsed tool call, results table, centered equation, and Python code](docs/rich-viewer-demo.png)

*Both examples use fictional data. The Viewer preview renders a sample terminal frame. Its controls and status labels are in Korean.*

## Install

Clone this repository or choose **Code → Download ZIP**, extract it, and open the project folder in a local terminal. Use macOS or Linux with [Node.js](https://nodejs.org/) 22 or later. Herdr is required for the popup shortcuts.

| Tool | Additional requirements |
|---|---|
| File Transfer | OpenSSH for remote transfers. Configure host aliases in `~/.ssh/config`. |
| Rich Viewer | Python 3.9+, npm, and a terminal with Kitty graphics support, such as Ghostty. The installer uses a pinned copy of MathJax 3.2.2. |
| Viewer on macOS | Xcode Command Line Tools and `brew install librsvg pkg-config` |
| Viewer on Linux | `rsvg-convert`, provided by `librsvg2-bin` on Debian and Ubuntu. Install Pillow for non-PNG images. |

Choose **one** installation command. If you already use `hft`, the last command adds just the Viewer.

~~~sh
./hmf install --all
./hmf install file-transfer
./hmf install rich-viewer
~~~

Use `--dry-run` to preview changes, `--no-shortcut` to skip shortcut registration, or `--no-reload` to reload the Herdr configuration yourself. The original `node install.mjs` and `node install.mjs --no-shortcut` commands still install File Transfer only.

## Shortcuts

### File Transfer

In the file browser, press `h` to choose a host, `Tab` to switch panes, `Space` to mark files, `c` to preview a transfer, and `j` to inspect the queue. Press `q` to quit.

For scripts, use `~/.local/bin/hft` or put `~/.local/bin` on your `PATH`. Replace the sample hosts `archive` and `staging` with your SSH aliases. The destination directory must exist. `plan` checks a transfer without copying, and `cp` asks for confirmation.

~~~sh
hft tui . archive:
hft plan ./reports archive:/srv/exports
hft cp ./reports archive:/srv/exports
hft plan archive:/srv/exports/reports staging:/srv/imports
hft queue
~~~

### Rich Viewer

Try a synthetic conversation without opening an agent session.

~~~sh
~/.local/share/herdr-rich-viewer/rich-viewer --demo math
~~~

| Keys | Action |
|---|---|
| `g` / `G` | Jump to the first message / follow the latest |
| `↑` `↓`, scroll wheel, `PageUp` `PageDown` | Scroll through the conversation |
| `/` then `Enter`, `n` / `N` | Search, then move between matches |
| `Tab` or `[` `]`, then `Y` | Select an item and copy the message |
| `T` | Fold or expand tool history |
| `L` / `C` | Show LaTeX source / copy the selected equation |
| `+` `-` `0` | Zoom in, zoom out, or reset equations and images |
| `?`, `q` or `Esc` | Show help, quit, or dismiss the active search |

**Which history is available?** For Codex and Claude Code, `세션 기록` indicates a verified transcript. The Viewer loads the latest page first and reads older pages on demand. If the session cannot be uniquely identified, `화면만 보기` means only the selected pane’s visible text is available. Antigravity CLI uses up to eight recent chunks from its local search index.

**Remote sessions.** Direct SSH and Docker commands need an explicit session ID and Python 3 on the target to read a transcript. SSH targets must match an enabled Herdr machine. Nested shells and sessions without a reliable ID may show only the current screen. The Viewer does not send input to the agent, save a separate transcript, or fetch remote image URLs.

## Updates

Run these examples from the project folder. To update, first pull the desired revision or extract the newer release, then run `./hmf update --all`. Each command below is independent.

| Command | Purpose |
|---|---|
| `./hmf doctor` | Check the installation |
| `./hmf keys list` | Inspect shortcuts |
| `./hmf keys set rich-viewer prefix+v` | Move the Viewer shortcut to prefix, then `v` |
| `./hmf update --all` | Update installed tools from this checkout |
| `./hmf rollback rich-viewer` | Restore the previous Viewer installation if available |
| `./hmf remove rich-viewer` | Remove only the Viewer |

The installer records file checksums and keeps private rollback copies under `~/.local/share/herdr-myfunction`. Existing standalone installations must first be adopted with `./hmf install file-transfer` or `./hmf install rich-viewer`. An active transfer service defers File Transfer updates. Removing a feature keeps transfer queues and user files.

## License

[MIT License](LICENSE). File Transfer is based on [File Transfer by latuannetnam](https://github.com/latuannetnam/my-herdr-mods/tree/e2588a8430b28f682b07dac293f24c9d99ece05f/file-transfer).
