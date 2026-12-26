# FSync for Obsidian

[한국어 안내](#한국어-안내) · The interface follows Obsidian’s language. Korean and English are supported.

Requires Obsidian 1.11.4 or later. Requires a separate FSync server. Install FSync Server separately or use your existing endpoint.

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

The summary shows status, last completed scan, tracked file count and pending items. Local edits schedule a check after about one second. Choose 2, 5, 15, 30 or 60 seconds for foreground server checks. Enter excluded folder paths relative to the vault, one per line, then select **Test and save**. Set exclusions on each device. Excluding a folder keeps both copies and the old baseline. Re-enabling resumes reconciliation, including pending deletions.

## Protect your work

Select **Review → Compare** to inspect both copies. Text previews highlight differing lines at the same line number (first 500 lines, up to 256 KiB). Attachments and larger files show size and a hash prefix. Confirm the replacement or cancel to keep both versions pending.

- **Review** lets you choose which copy replaces the other. A changed version invalidates the previous choice. Five or more deletions in a single scan require individual approval. Smaller batches can sync automatically.
- **Backups** restores a separate copy under FSync-Recovered. This folder also syncs. Keep independent backups of your vault.
- **Pause sync** stops automatic sync without requiring a working connection. Use **Show last sync error** from the command palette to diagnose failures.
- FSync sends file paths, contents, hashes and revision metadata to your server. The server stores readable file history. Config files and trash are excluded. The setup code contains the same secret as your API token.

## Troubleshooting

If the phone cannot connect, check that the URL uses HTTPS and points to the server. A localhost URL always refers to the device running Obsidian. For a rejected token, copy a fresh code from the running installation. If you use your own reverse proxy, enter the external URL and token manually.

## Development

With Node.js 24, run `npm ci`, `npm run check`, `npm test` and `npm run build` here. Release main.js, manifest.json and styles.css separately under the exact version tag. The repository contains the source and tests.

Copyright © 2026 F2X0321. [GNU GPL version 3 only](LICENSE).

## 한국어 안내

Obsidian 1.11.4 이상과 별도로 설치한 FSync 서버가 필요합니다.

### 기기 연결

1. 볼트를 백업하고 GitHub 릴리스의 main.js, manifest.json, styles.css만 `.obsidian/plugins/fsync/`에 넣습니다. 커뮤니티 플러그인에서 FSync를 켭니다. 언어는 Obsidian 설정을 따릅니다.
2. **설정 → FSync**에서 연결 코드 전체를 중괄호까지 붙여 넣습니다. 또는 서버 주소를 먼저 입력하고 API 토큰을 입력합니다. 주소를 바꾸면 토큰 입력란이 초기화됩니다.
3. 주소를 확인하고 자동 동기화를 끈 상태로 **연결 확인 후 저장**을 누릅니다. **지금 동기화** 후 파일을 확인하고 자동 동기화를 켜서 다시 저장하세요. 

기존 FSync는 비활성화하고 앱을 완전히 종료한 뒤 위 세 파일만 교체하세요. 이전 obsidian-sync 사용자는 기존 폴더를 별도 백업하고 fsync로 이름을 바꿔 주세요. data.json과 backups를 유지하고 FSync만 켜세요.

### 백업과 문제 해결

- 첫 연결에서 한쪽에만 있는 파일은 복사하고, 같은 경로의 내용이 다르면 보류합니다. **검토**에서 사용할 버전을 고르세요. 한 번에 5개 이상 삭제 예정이면 개별 승인이 필요합니다. 더 적은 수는 자동 반영될 수 있습니다.
- **백업**에서 복원한 파일은 FSync-Recovered에 새 사본으로 저장되며 동기화 대상입니다. 별도 백업도 유지하세요.
- 휴대폰에서는 localhost 대신 서버의 HTTPS 주소를 사용하세요. 로컬 API 확인만으로 외부 연결까지 검증되지는 않습니다.
- 코드가 다시 필요하면 실행 중인 서버에서 `node setup.mjs --show-code`를 사용합니다. 코드는 전체 볼트에 접근 가능한 토큰을 포함합니다. 다른 사람에게 공유하지 마세요.
- 서버는 파일 내용과 이력을 읽을 수 있습니다. 종단간 암호화는 지원하지 않습니다. 서버를 중지하고 data 폴더를 백업하세요. .env도 안전한 곳에 보관하세요.



### 0.5.0 동기화 옵션

설정 상단에서 마지막 검사, 기록 파일 수와 검토 건수를 확인하세요. 서버 확인 주기는 2~60초입니다. 제외 폴더는 볼트 기준 한 줄에 한 경로씩 기기별로 설정하고 연결 확인 후 저장하세요. 제외 해제 시 삭제를 포함한 변경 반영이 재개됩니다.

검토 → 비교에서 같은 줄 번호의 내용을 대조합니다. 256 KiB 이하 텍스트는 처음 500줄까지, 첨부파일과 큰 파일은 크기와 해시 일부를 표시합니다. 버전 선택 후 교체를 확인하세요.
