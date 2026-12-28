#!/bin/zsh
# 发布打包：完整构建 → .app → zip + 校验和 → 提示 gh release 命令
# 用法: scripts/release.sh <version>   如 scripts/release.sh 0.1.0
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=${1:?用法: scripts/release.sh <version>（如 0.1.0）}
export VERSION

echo "==> 打包 v$VERSION"
scripts/package-app.sh

ZIP="VoiceStudio-v$VERSION-arm64.zip"
echo ""
echo "==> 发布（需已 gh auth login 且仓库有 origin）"
echo "  git tag v$VERSION && git push origin main --tags"
echo "  gh release create v$VERSION dist/$ZIP dist/$ZIP.sha256 --title 'v$VERSION' --notes-file <notes.md>"
