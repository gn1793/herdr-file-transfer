# Herdr MyFunction

[한국어](README.ko.md) · [Install](#install) · [Shortcuts](#shortcuts) · [Updates](#updates)

Move files over SSH and read AI conversations without leaving your terminal. Install either tool on its own or open both from Herdr. With the default Herdr prefix, press **Ctrl+B**, release it, then press **f** or **m**.

## File Transfer · Ctrl+B → f

Choose an SSH host, open the destination folder, and drag files between panes. Follow progress in the queue while you browse. The same transfer engine is available from the standalone `hft` command.

![Two-pane file browser showing a dataset upload to the example SSH host archive at 65% and a second, verified transfer](docs/hft-demo.png)

## Rich Viewer · Ctrl+B → m

Open a read-only view of questions and final answers from the selected agent pane. Click an attachment to preview it alongside the conversation. Press `T` to see progress messages and tool calls. Markdown, tables, and highlighted code stay in terminal text. Equations and images use terminal graphics.

![Conversation comparing three fictional forecast models, with a results table and a centered equation beside a PDF report](docs/rich-viewer-demo.png)

*Both examples render terminal output from the installed tools using fictional data. Controls and labels are in Korean. Fonts and colors may vary by terminal.*

## Install

Clone this repository or choose **Code → Download ZIP**, extract it, and open the project folder in a local terminal. Use macOS or Linux with [Node.js](https://nodejs.org/) 22 or later. Herdr is required for the popup shortcuts.

| Tool | Additional requirements |
|---|---|
| File Transfer | OpenSSH for remote transfers. Configure host aliases in `~/.ssh/config`. |
| Rich Viewer | Stable Rust and Cargo at build time, Python 3.9+, npm, and a terminal with Kitty graphics support, such as Ghostty. The installer uses a pinned copy of MathJax 3.2.2. |
| Viewer on macOS | Xcode Command Line Tools and `brew install librsvg pkg-config` |
| Viewer on Linux | SQLite development files and `rsvg-convert` (`libsqlite3-dev` and `librsvg2-bin` on Debian and Ubuntu). Install FFmpeg for additional image formats. |

The Viewer uses Rust for its interface and local Codex and Claude Code transcripts. Python handles installation checks, SSH, Docker and Antigravity adapters, and the fallback UI. Prefix the Viewer command with `HRV_BACKEND=python` to use the fallback for one launch.

Choose **one** installation command. If you already use `hft`, the last command adds just the Viewer.

~~~sh
./hmf install --all
./hmf install file-transfer
./hmf install rich-viewer
~~~

Use `--dry-run` to preview changes, `--no-shortcut` to skip shortcut registration, or `--no-reload` to reload the Herdr configuration yourself. The original `node install.mjs` and `node install.mjs --no-shortcut` commands still install File Transfer only.

## Shortcuts

### File Transfer

In the file browser, press `h` to choose a host, `Tab` to switch panes, `Space` to mark files, `c` to preview a transfer, `m` for more actions, and `j` to inspect the queue. Press `q` to quit.

For scripts, use `~/.local/bin/hft` or put `~/.local/bin` on your `PATH`. Replace the sample hosts `archive` and `staging` with your SSH aliases. The destination directory must exist. `plan` checks a transfer without copying, and `cp` asks for confirmation.

~~~sh
hft tui . archive:
hft plan ./reports archive:/srv/exports
hft cp ./reports archive:/srv/exports
hft plan archive:/srv/exports/reports staging:/srv/imports
hft queue
~~~

### Rich Viewer

The default view shows questions and completed replies. For current Codex logs the viewer uses the response saved at task completion. Older logs or sources without completion markers may still include intermediate replies.

Click a file name or image in the conversation to preview it on the right. Narrow terminals show the preview over the conversation. PDFs open one page at a time on macOS. CSV and TSV previews keep the header visible. Images, Markdown, code and plain text are also supported. Large previews may be truncated.

Try a synthetic conversation without opening an agent session.

~~~sh
~/.local/share/herdr-rich-viewer/rich-viewer --demo math
~~~

| Keys | Action |
|---|---|
| `g` / `G` | Jump to the first message / follow the latest |
| `↑` `↓`, scroll wheel, `PageUp` `PageDown` | Scroll through the conversation |
| `/` then `Enter`, `n` / `N` | Search, then move between matches |
| `[` `]`, then `Y` | Select an item in chat and copy the message |
| `Tab`, then `Enter` | Select and open a visible attachment |
| `Tab`, `<` `>` | With a preview open, switch focus or adjust the split |
| `←` `→`, `↑` `↓` | Change PDF pages or scroll tables and text. Pan a zoomed image with `h j k l` |
| `w` / `0` | Fit a PDF to the pane width / show the whole page |
| `T`, `t` | Toggle full activity, expand or collapse tools in full activity |
| `L` / `C` | Show LaTeX source / copy the selected equation |
| `+` `-` `0` | Zoom in, zoom out, or reset equations and images |
| `?`, `q`, `Esc` | Show help, quit, or close the active search or preview first |

The preview reads files in the session working directory and supported attached images. Remote files are read from the selected machine on demand with a 6 MiB limit. The viewer does not download external image URLs.

**Which history is available?** For Codex and Claude Code, the Viewer loads the latest page of the selected transcript first and reads older pages on demand. If the session cannot be uniquely identified, `화면만 보기` means only the selected pane’s visible text is available. Antigravity CLI uses up to eight recent chunks from its local search index.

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
