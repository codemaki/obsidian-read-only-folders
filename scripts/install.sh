#!/bin/sh
# 사용법: scripts/install.sh /path/to/vault
# 빌드 결과물을 vault 의 .obsidian/plugins/read-only-folders/ 에 복사한다.
set -e
VAULT="$1"
if [ -z "$VAULT" ] || [ ! -d "$VAULT/.obsidian" ]; then
	echo "사용법: $0 <vault 경로>  (.obsidian 폴더가 있는 vault 여야 함)" >&2
	exit 1
fi
cd "$(dirname "$0")/.."
npm run build
DEST="$VAULT/.obsidian/plugins/read-only-folders"
mkdir -p "$DEST"
cp main.js manifest.json styles.css "$DEST/"
echo "설치 완료: $DEST"
echo "Obsidian 에서 설정 → 커뮤니티 플러그인 → 'Read-only Folders' 를 켜세요. (이미 켜져 있었다면 껐다 켜거나 Obsidian 재시작)"
