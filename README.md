# FSync for Obsidian

[English](#english) · [한국어 안내](#한국어-안내)

## English

The FSync plugin does not work without a hosted server.

Obsidian 1.11.4+, a separately installed FSync plugin, and an FSync server are required. Set up and start the server first, then enter the server address and API token or setup code in the plugin settings.
The server can be downloaded [here](https://github.com/FFX0321/fsync-server/releases/latest).

### Installation and connection

Back up your vault.
In **Settings → FSync**, paste the setup code shown in the server terminal, or enter the server address and API key.
Press **Test and save** below to check the connection to the server. (No files are transferred at this step.)
Once connected to the server, press **Sync now** to check, then enable automatic sync if needed.

### Automatic sync

The plugin uploads files to the server 2 seconds after they are modified. While Obsidian is open, it checks for server changes every 5 seconds.
If a file conflict occurs, review both files and choose a version.

For other questions, contact f2xm0321@gmail.com.
You can also report issues on [GitHub Issues](https://github.com/FFX0321/fsync-plugin/issues).

If you have trouble setting up the server, please contact me.
I'm happy to help. :D

## 한국어 안내

FSync 플러그인은 호스팅 서버 없이는 작동하지 않습니다.

Obsidian 1.11.4+, 별도 설치 FSync 플러그인, FSync 서버가 필요합니다.
서버를 먼저 설치하고 실행한 뒤, 서버 주소와 API 토큰 또는 연결 코드를 플러그인 설정에 입력하세요.
서버는 [여기](https://github.com/FFX0321/fsync-server/releases/latest)에서 다운받을 수 있습니다.

설치 및 연결
보관함을 백업하세요. 
설정 -> FSync에서 서버 터미널에 표시된 연결 코드를 붙여넣거나 서버의 주소, API 키를 입력하세요.
아래의 연결 확인 및 저장을 눌러 서버와의 연결을 확인합니다. (이 단계에서 파일은 전송 되지 않습니다.)
서버와 연결이 되었다면, 지금 동기화를 눌러 확인한뒤 필요하다면 자동 동기화를 활성화하세요.

자동 동기화
파일이 수정된지 2초 뒤 서버로 파일을 업로드합니다. Obsidian이 켜저있는 동안 5초마다 서버의 변경사향을 업데이트합니다.
만약 파일 충돌이 생길 경우 양쪽 파일을 검토하고 버전을 선택하세요.

기타 문의 사항은
f2xm0321@gmail.com으로 문의하세요.
혹은 github의 Issues의 제보해도 됩니다.

만약 서버 설정이 어렵다면 문의하세요.
친절하게 도와드립니다. :D

## Development

With Node.js 24, run `npm ci`, `npm run check` and `npm run build` here. Release `main.js`, `manifest.json` and `styles.css` separately under the exact version tag. The repository contains the source.

Copyright © 2026 F2X0321. [GNU GPL version 3 only](LICENSE).
