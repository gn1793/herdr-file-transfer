# Herdr MyFunction

[English](README.md) · [설치](#설치) · [단축키](#단축키) · [업데이트](#업데이트)

터미널에서 SSH로 파일을 전송하고 AI 에이전트와 나눈 대화를 읽을 수 있습니다. 두 기능을 함께 설치하거나 필요한 기능만 선택하세요. Herdr 기본 설정에서는 **Ctrl+B**를 눌렀다 놓은 뒤 **f** 또는 **m**을 누릅니다.

## File Transfer · Ctrl+B → f

SSH 호스트를 선택하고 받을 폴더를 연 뒤 반대편 패널에서 파일을 끌어 놓으세요. 폴더를 탐색하면서 하단 대기열에서 진행 상황을 확인할 수 있습니다. 터미널 명령이나 스크립트에서는 `hft`를 단독으로 사용할 수 있습니다.

![두 패널 파일 탐색기에서 예시 SSH 서버 archive로 데이터 세트를 65% 전송했고 다른 파일은 검증을 마친 모습](docs/hft-demo.png)

## Rich Viewer · Ctrl+B → m

선택한 에이전트의 질문과 최종 답변을 읽기 전용 팝업에서 확인하세요. 파일을 클릭하면 오른쪽에 미리보기가 열립니다. `T`를 누르면 중간 답변과 도구 기록도 확인할 수 있습니다. Markdown 본문과 표, 구문을 강조한 코드는 터미널 텍스트로 표시하고 수식과 이미지는 그래픽으로 표시합니다.

![왼쪽에 세 모델을 비교하는 대화와 표, 중앙 정렬 수식이 있고 오른쪽에 PDF 보고서가 열린 예시](docs/rich-viewer-demo.png)

*두 화면 모두 가상 데이터를 사용했습니다. 설치된 두 프로그램의 터미널 출력을 별도로 렌더링해 실제 터미널과 글꼴이나 색상이 다를 수 있습니다.*

## 설치

이 저장소를 복제하거나 **Code → Download ZIP**에서 내려받아 압축을 푼 뒤, 로컬 터미널에서 프로젝트 폴더를 여세요. macOS 또는 Linux와 [Node.js](https://nodejs.org/) 22 이상이 필요합니다. 팝업 단축키를 쓰려면 Herdr도 설치하세요.

| 기능 | 추가 준비 사항 |
|---|---|
| File Transfer | 원격 전송 시 OpenSSH가 필요합니다. `~/.ssh/config`에 호스트 별칭을 등록하세요. |
| Rich Viewer | 빌드용 Rust 안정 버전과 Cargo, Python 3.9 이상, npm, Ghostty처럼 Kitty 그래픽을 지원하는 터미널이 필요합니다. 설치기는 MathJax 3.2.2를 사용합니다. |
| macOS용 Viewer | Xcode Command Line Tools와 `brew install librsvg pkg-config` |
| Linux용 Viewer | Debian·Ubuntu에서는 `libsqlite3-dev`와 `librsvg2-bin`을 설치하세요. 추가 이미지 형식을 보려면 FFmpeg도 설치하세요. |

Viewer의 화면과 로컬 Codex·Claude Code 기록 처리는 Rust가 담당합니다. 설치 확인, SSH·Docker·Antigravity 연동과 호환 모드에는 Python을 사용합니다. 기존 Python 화면으로 한 번 실행하려면 실행 명령 앞에 `HRV_BACKEND=python`을 붙이세요.

아래에서 **하나만** 선택해 실행하세요. 이미 `hft`를 사용한다면 마지막 명령으로 Viewer만 추가할 수 있습니다.

~~~sh
./hmf install --all
./hmf install file-transfer
./hmf install rich-viewer
~~~

`--dry-run`으로 변경 사항을 미리 볼 수 있습니다. 단축키를 등록하지 않으려면 `--no-shortcut`을, Herdr 설정을 직접 다시 불러오려면 `--no-reload`를 붙이세요. 기존 `node install.mjs`와 `node install.mjs --no-shortcut`은 계속 File Transfer만 설치합니다.

## 단축키

### File Transfer

파일 탐색기에서 `h`로 호스트를 선택하고 `Tab`으로 패널을 전환합니다. `Space`로 전송할 파일을 표시하고 `c`로 미리 보세요. `m`으로 더보기를, `j`로 대기열을 열고 `q`로 종료합니다.

스크립트에서는 `~/.local/bin/hft`를 직접 쓰거나 `~/.local/bin`을 `PATH`에 추가하세요. 아래의 `archive`와 `staging`은 가상의 SSH 별칭입니다. 사용할 별칭으로 바꾸고 목적지 폴더를 미리 준비하세요. `plan`은 파일을 복사하지 않고 전송 가능 여부를 점검하며, `cp`는 확인 후 복사합니다.

~~~sh
hft tui . archive:
hft plan ./reports archive:/srv/exports
hft cp ./reports archive:/srv/exports
hft plan archive:/srv/exports/reports staging:/srv/imports
hft queue
~~~

### Rich Viewer

기본 화면에는 질문과 완료된 답변이 표시됩니다. 최신 Codex 기록에서는 작업 완료 시 저장된 답변을 사용합니다. 이전 형식이나 완료 정보가 없는 기록에서는 진행 메시지를 완전히 구분하기 어려울 수 있습니다.

대화의 파일명이나 이미지를 클릭하면 오른쪽에 미리보기가 열립니다. 창이 좁으면 미리보기가 대화 영역을 덮습니다. PDF는 macOS에서 페이지별로 표시하며 CSV·TSV는 첫 행을 고정합니다. 이미지, Markdown, 코드와 텍스트도 지원합니다. 큰 파일은 일부만 표시될 수 있습니다.

에이전트 세션을 열지 않고 예시 대화로 수식 표시를 확인할 수 있습니다.

~~~sh
~/.local/share/herdr-rich-viewer/rich-viewer --demo math
~~~

| 키 | 동작 |
|---|---|
| `g` / `G` | 첫 메시지로 이동 / 최신 대화로 돌아가 새 답변 따라가기 |
| `↑` `↓`, 마우스 휠, `PageUp` `PageDown` | 대화 스크롤 |
| `/` 입력 후 `Enter`, `n` / `N` | 검색 후 일치하는 메시지 사이 이동 |
| `[` `]`, 이어서 `Y` | 대화에서 항목을 선택한 뒤 메시지 복사 |
| `Tab`, 이어서 `Enter` | 보이는 첨부 파일 선택 후 열기 |
| `Tab`, `<` `>` | 미리보기가 열려 있을 때 대화와 파일 사이 전환, 영역 너비 조절 |
| `←` `→`, `↑` `↓` | PDF 페이지 이동 또는 표와 텍스트 스크롤. 확대한 이미지는 `h j k l`로 이동 |
| `w` / `0` | PDF 너비 맞춤 / 한 페이지 전체 보기 |
| `T`, `t` | 전체 기록과 기본 화면 전환, 전체 기록에서 도구 내역 펼치기·접기 |
| `L` / `C` | LaTeX 원문 보기 / 선택한 수식 원문 복사 |
| `+` `-` `0` | 수식과 이미지 확대·축소·초기화 |
| `?`, `q`, `Esc` | 도움말, 종료, 검색이나 미리보기부터 닫기 |

미리보기는 해당 세션 작업 폴더 안의 파일과 지원되는 첨부 이미지를 읽습니다. 원격 경로는 해당 머신에서 선택한 파일만 읽으며 6 MiB로 제한됩니다. 외부 이미지 주소는 다운로드하지 않습니다.

**어디까지 읽을 수 있나요?** Codex와 Claude Code에서는 선택한 세션의 최신 내용부터 열고 필요할 때 이전 페이지를 읽습니다. 대화 하나를 확정할 수 없어 `화면만 보기`가 표시되면 해당 패널에 보이는 텍스트만 읽을 수 있습니다. Antigravity CLI는 로컬 검색 색인의 최근 데이터 블록을 최대 8개까지 읽습니다.

**원격 세션**에서 SSH 또는 Docker로 직접 실행한 에이전트의 기록을 읽으려면 명시적인 세션 ID와 대상 환경의 Python 3이 필요합니다. SSH 대상은 활성화된 Herdr 머신과 일치해야 합니다. 중첩된 셸이나 세션 ID를 확인할 수 없는 환경에서는 현재 화면만 보일 수 있습니다. Viewer는 에이전트에 입력을 보내거나 대화 사본을 별도로 저장하지 않으며, 이미지 URL에 접속하지 않습니다.

## 업데이트

프로젝트 폴더에서 필요한 명령을 각각 실행하세요. 업데이트할 때는 원하는 버전의 소스를 받거나 새 릴리스의 압축을 푼 다음 `./hmf update --all`을 실행합니다.

| 명령 | 용도 |
|---|---|
| `./hmf doctor` | 설치 상태 진단 |
| `./hmf keys list` | 단축키 확인 |
| `./hmf keys set rich-viewer prefix+v` | Viewer 단축키를 접두키 다음 `v`로 변경 |
| `./hmf update --all` | 현재 소스 기준으로 설치된 기능만 업데이트 |
| `./hmf rollback rich-viewer` | 이전 설치본이 있으면 Viewer 복구 |
| `./hmf remove rich-viewer` | Viewer만 삭제 |

설치기는 `~/.local/share/herdr-myfunction`에 관리 파일의 체크섬과 복구용 사본을 보관합니다. 기존 단독 설치본은 `./hmf install file-transfer` 또는 `./hmf install rich-viewer`로 한 번 등록하세요. 전송 서비스가 실행 중이면 File Transfer 업데이트를 보류합니다. 기능을 삭제해도 기존 전송 대기열과 사용자 파일은 유지합니다.

## 라이선스

[MIT 라이선스](LICENSE)를 따릅니다. File Transfer는 [latuannetnam의 File Transfer](https://github.com/latuannetnam/my-herdr-mods/tree/e2588a8430b28f682b07dac293f24c9d99ece05f/file-transfer)를 바탕으로 만들었습니다.
