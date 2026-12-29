# FSync for Obsidian

[한국어 안내](#한국어-안내) · The interface follows Obsidian’s language. Korean and English are supported.

Requires Obsidian 1.11.4 or later and a separately installed FSync server. The plugin does not include or start the server, so syncing cannot work until the server is running and its URL and API token (or setup code) are entered in plugin settings.

## Set up the server

Download the latest **FSync Server installer** from [FSync Server GitHub Releases](https://github.com/FFX0321/fsync-server/releases/latest). On your Linux server, install Node.js 24 and Docker Compose v2. Extract `compose.yaml` and `setup.mjs` together into a folder outside your vault, open a terminal in that folder, and run:

```sh
node setup.mjs
```

Follow the prompts to start the server. The default local address is `http://127.0.0.1:1717`. To connect from another device, use a server address that device can reach. The installer starts the FSync API only; it does not configure public internet access or a reverse proxy. Keep the setup code private. Run `node setup.mjs --show-code` in a private terminal on the server to display it again.

## Install or upgrade

Back up the vault. Extract only `main.js`, `manifest.json` and `styles.css` from the GitHub release into `.obsidian/plugins/fsync/`. Enable FSync under **Settings → Community plugins**. Keep the server source outside your vault.

**Upgrading FSync** — Disable FSync, quit Obsidian, replace those three files and enable it again. Keep data.json and backups. Existing automatic sync preferences are preserved.

**Migrating from obsidian-sync** — Disable the old community plugin and quit Obsidian. Back up its folder privately. Rename the folder from obsidian-sync to fsync, then replace the three files above. Enable only FSync. Legacy tokens move to Obsidian Keychain on first load. Older backups can still contain plaintext credentials.

## First sync

1. Open **Settings → FSync**. Paste the entire private setup code from your terminal, including the braces. Alternatively, enter the server URL first and then its API token. Changing the address clears the token field.
2. Check that the address belongs to your server. Select **Test and save** with **Automatic sync** off. The check reads the server file list without transferring note contents.
3. Select **Sync now**. On first sync, files found on only one side are copied. Different versions at the same path are held for review.
4. Check your notes. Enable **Automatic sync** and select **Test and save** again. Repeat on the next device using the same server. Never share a setup code with another user.

## Sync settings

The summary shows status, last completed scan, tracked file count and pending items. Local file changes upload after 2 seconds. FSync checks for server changes every 5 seconds while Obsidian is visible. Enter excluded folder paths relative to the vault, one per line, then select **Test and save**. Set exclusions on each device. Excluding a folder keeps both copies and the old baseline. Re-enabling resumes reconciliation, including pending deletions.

## Protect your work

Select **Review → Compare** to inspect both copies. Text previews highlight differing lines at the same line number (first 500 lines, up to 256 KiB). Attachments and larger files show size and a hash prefix. Confirm the replacement or cancel to keep both versions pending.

Local files with no entry on the current server upload automatically, even when an old sync baseline exists. A server file or deletion at the same path still goes through conflict review when the copies disagree.

- **Review** lets you choose which copy replaces the other. A changed version invalidates the previous choice. Five or more deletions in a single scan require individual approval. Smaller batches can sync automatically.
- **Backups** restores a separate copy under FSync-Recovered. This folder also syncs. Keep independent backups of your vault.
- **Pause sync** stops automatic sync without requiring a working connection. Use **Show last sync error** from the command palette to diagnose failures.
- FSync sends file paths, contents, hashes and revision metadata to your server. The server stores readable file history. Config files and trash are excluded. The setup code contains the same secret as your API token.

## 한국어 안내

Obsidian 1.11.4 이상과 별도로 설치한 FSync 서버가 필요합니다. 플러그인만으로는 동기화할 수 없습니다. 서버를 먼저 설치하고 실행한 뒤 서버 주소와 API 토큰 또는 연결 코드를 플러그인 설정에 입력하세요. 서버와 플러그인은 따로 배포됩니다.

### 서버 설치

[FSync 서버 최신 릴리스](https://github.com/FFX0321/fsync-server/releases/latest)에서 서버 설치 파일을 받으세요. Linux 서버에 Node.js 24와 Docker Compose v2를 준비한 뒤, 압축 파일의 `compose.yaml`과 `setup.mjs`를 함께 보관함 바깥 폴더에 풉니다. 해당 폴더에서 터미널을 열고 다음을 실행하세요.

```sh
node setup.mjs
```

안내에 따라 서버를 시작합니다. 기본 로컬 주소는 `http://127.0.0.1:1717`입니다. 다른 기기에서 연결하려면 그 기기에서 접근 가능한 서버 주소를 사용하세요. 설치 프로그램은 FSync API만 실행하며 외부 인터넷 공개나 리버스 프록시는 설정하지 않습니다. 연결 코드는 비밀 정보이므로 공유하지 마세요. 서버에서 `node setup.mjs --show-code`를 실행하면 코드를 다시 볼 수 있습니다.

### 설치 및 연결

1. 보관함을 백업하고 GitHub 릴리스 ZIP에서 `main.js`, `manifest.json`, `styles.css`를 `.obsidian/plugins/fsync/`에 복사합니다. Obsidian 설정의 **커뮤니티 플러그인**에서 FSync를 켭니다.
2. **설정 → FSync**에서 서버 터미널에 표시된 비공개 연결 코드를 붙여넣거나 서버 주소와 API 토큰을 입력합니다. 서버 주소를 바꾸면 토큰 입력값이 초기화됩니다.
3. 서버 주소를 확인하고 **자동 동기화**를 끈 상태로 **연결 확인 및 저장**을 눌러 연결을 확인합니다. 이 단계에서는 파일 내용은 전송하지 않습니다.
4. **지금 동기화**를 눌러 첫 동기화를 확인한 다음 자동 동기화를 켭니다. 같은 서버를 쓰는 다른 기기에서도 연결 코드를 사용해 설정합니다. 연결 코드는 API 토큰과 같은 비밀 정보이므로 공유하지 마세요.

### 동기화 동작

파일을 수정하면 2초 뒤 서버로 업로드합니다. Obsidian이 화면에 열려 있는 동안 서버 변경은 5초마다 확인합니다. 서버에 없는 로컬 파일은 자동 업로드하고, 같은 경로의 내용이 서로 다르면 검토 대상으로 표시합니다.

**검토**에서 양쪽 파일을 비교하고 사용할 버전을 고를 수 있습니다. **백업**에서 복구한 파일은 `FSync-Recovered`에 별도 저장되며 동기화 대상에 포함됩니다. 독립적인 백업도 유지하세요.

### 문제 해결

연결되지 않으면 서버가 실행 중인지, 입력한 주소가 해당 서버의 주소인지 확인하세요. `localhost`는 Obsidian을 실행 중인 기기 자신을 가리킵니다. 토큰이 거절되면 서버에서 새 연결 코드를 복사하세요. 외부 접속에 리버스 프록시를 쓴다면 플러그인에는 외부에서 접근 가능한 주소를 입력합니다.

## Development

With Node.js 24, run `npm ci`, `npm run check` and `npm run build` here. Release `main.js`, `manifest.json` and `styles.css` separately under the exact version tag. The repository contains the source.

Copyright © 2026 F2X0321. [GNU GPL version 3 only](LICENSE).