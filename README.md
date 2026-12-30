# Herdr File Transfer

`hft` is a standalone CLI for copying files and folders between your computer and SSH servers. Its two-pane terminal browser lets you drag files between folders and track transfers in real time. You can also use `hft cp` in scripts.

![HFT demo showing a local folder, the example SSH server archive, and an upload in progress](docs/hft-demo.png)

## Installation

On macOS or Linux, install [Node.js](https://nodejs.org/) 22 or later and run these commands in a local terminal.

```sh
git clone https://github.com/gn1793/herdr-file-transfer.git
cd herdr-file-transfer
node install.mjs --no-shortcut
~/.local/bin/hft
```

Press **h** to choose a host from your OpenSSH configuration. To add the optional Herdr TUI shortcut, run `node install.mjs` in the same directory.

**한국어** · 위 명령으로 설치한 뒤 `h`를 눌러 SSH 서버를 선택하세요. 받을 폴더를 열고 반대편 패널에서 파일을 끌어 놓으면 복사가 시작됩니다.

[MIT License](LICENSE) · Based on [File Transfer by latuannetnam](https://github.com/latuannetnam/my-herdr-mods/tree/e2588a8430b28f682b07dac293f24c9d99ece05f/file-transfer).
