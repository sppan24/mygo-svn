#!/usr/bin/env bash
set -euo pipefail

LEVEL="${1:-patch}"
case "$LEVEL" in
  patch|minor|major) ;;
  *) echo "用法: scripts/release.sh [patch|minor|major]（默认 patch）" >&2; exit 1 ;;
esac

if [ -n "$(git status --porcelain)" ]; then
  echo "工作区有未提交改动，请先提交。" >&2
  exit 1
fi

if git rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
  if [ "$(git rev-list --count '@{u}..HEAD')" -gt 0 ]; then
    echo "当前分支有未推送提交，请先推送。" >&2
    exit 1
  fi
fi

LATEST="$(git tag --list 'v*' --sort=-v:refname | head -1 || true)"
if [ -z "$LATEST" ]; then
  VERSION="0.1.0"
else
  core="${LATEST#v}"
  IFS=. read -r maj min pat <<< "$core"
  if ! [[ "$maj" =~ ^[0-9]+$ && "$min" =~ ^[0-9]+$ && "$pat" =~ ^[0-9]+$ ]]; then
    echo "无法从标签 $LATEST 递增版本号（需要 vX.Y.Z）" >&2
    exit 1
  fi
  case "$LEVEL" in
    major) VERSION="$((maj + 1)).0.0" ;;
    minor) VERSION="$maj.$((min + 1)).0" ;;
    patch) VERSION="$maj.$min.$((pat + 1))" ;;
  esac
fi

TAG="v$VERSION"
if [ ! -f CHANGELOG.md ] || ! grep -Eq "^## \[?${VERSION//./\\.}(]| |$)" CHANGELOG.md; then
  echo "CHANGELOG.md 缺少 ## $VERSION 升级说明，请先补充。" >&2
  exit 1
fi

git tag -a "$TAG" -m "Release $TAG"
git push origin "$TAG"
echo "已发布标签 $TAG"
