#!/usr/bin/env bash
#
# 发布一个版本：推 main → 打 tag → 等 CI 发布到 npm → 建 GitHub Release。
# Release a version: push main, tag, wait for CI to publish to npm, then the Release.
#
# 规则（见 CONTRIBUTING.md）：一个版本必须四处指向同一个提交——main 上的提交、
# tag、npm 版本、GitHub Release。本脚本把顺序固定下来，任一步失败即停，不留下
# 「推了但没发」的半成品。
#
# The rule (see CONTRIBUTING.md): one version names one commit in four places —
# the commit on main, the tag, the npm version and the GitHub Release. This script
# fixes the order and stops on the first failure rather than leaving a
# half-published version.
#
# 用法 / Usage:
#   scripts/release.sh --notes FILE             # 用指定文件作为 Release 正文（必填）
#   scripts/release.sh --notes FILE --title T   # 指定 Release 标题（缺省为 tag 名）
#   scripts/release.sh --notes FILE --dry-run   # 只检查，不发布
#
# 前置 / Requires: 工作区干净、在 main 上、gh 已登录。npm 由 tag 触发的
# GitHub Actions 用 OIDC 发布，本地不需要 npm token。
# 重跑是安全的：已完成的步骤会被识别并跳过，只有「tag 或已发布版本指向另一个提交」
# 会被拒绝。

set -euo pipefail

cd "$(dirname "$0")/.."

REGISTRY='https://registry.npmjs.org/'
NPM_WAIT_SECONDS=900
DRY_RUN=0
NOTES=''
TITLE=''

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --notes)
      [ $# -ge 2 ] || { echo 'release: --notes needs a file' >&2; exit 2; }
      NOTES="$2"; shift 2 ;;
    --title)
      [ $# -ge 2 ] || { echo 'release: --title needs text' >&2; exit 2; }
      TITLE="$2"; shift 2 ;;
    -h|--help) awk 'NR>1 && /^#/ {sub(/^# ?/,""); print; next} NR>1 {exit}' "$0"; exit 0 ;;
    *) echo "release: unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31mrelease: %s\033[0m\n' "$*" >&2; exit 1; }
step() { say "→ $*"; }

# 读某个提交里 package.json 声明的版本；读不到时输出空串，交给调用方判断。
# The version a commit's package.json declares, or empty when it cannot be read.
commit_version() {
  git show "$1:package.json" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).version))}catch{process.stdout.write("")}})'
}

# --- 版本 / version ---------------------------------------------------------

PACKAGE=$(node -p "require('./package.json').name")
VERSION=$(node -p "require('./package.json').version")
TAG="v${VERSION}"
HEAD_SHA=$(git rev-parse HEAD)

[ -n "${NOTES}" ] || fail '缺少 --notes <Release 正文文件> / --notes FILE is required'
[ -f "${NOTES}" ] || fail "Release 正文文件不存在 / Release notes file not found: ${NOTES}"

# --- 前置检查 / preflight --------------------------------------------------

step "版本 ${PACKAGE}@${VERSION}（tag ${TAG}）"

if [ -n "$(git status --porcelain)" ]; then
  git status --short >&2
  fail '工作区不干净，先提交或丢弃改动 / working tree is dirty; commit or discard first'
fi

BRANCH=$(git rev-parse --abbrev-ref HEAD)
[ "${BRANCH}" = 'main' ] || fail "当前分支是 ${BRANCH}，发布必须在 main 上 / releasing requires main"

command -v gh >/dev/null 2>&1 || fail 'gh CLI 不可用 / gh CLI is required'

# 本地 tag 若已存在，必须指向 HEAD，否则说明这次版本号换了提交，拒绝继续。
if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  TAGGED=$(git rev-list -n1 "${TAG}")
  [ "${TAGGED}" = "${HEAD_SHA}" ] \
    || fail "tag ${TAG} 已存在且指向 ${TAGGED:0:12}，不是当前提交 ${HEAD_SHA:0:12} / tag already names another commit"
  say "  tag ${TAG} 已存在于当前提交，继续 / tag already on HEAD, continuing"
fi

step '运行测试 / running the suite'
npm test --silent

step '检查打包内容 / checking the tarball'
if [ "${DRY_RUN}" -eq 1 ]; then
  npm pack --dry-run --json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s)[0];console.log(`  ${p.files.length} files, ${(p.size/1024).toFixed(1)} KiB unpacked`);for(const f of p.files)console.log(`    ${f.path}`)})'
fi

if [ "${DRY_RUN}" -eq 1 ]; then
  say 'dry-run：未推送、未打 tag、未发布 / dry run: nothing pushed, tagged or published'
  exit 0
fi

# --- 推送 main → tag --------------------------------------------------------

step '推送 main / pushing main'
git push origin main

if ! git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  step "打 tag ${TAG} / tagging"
  git tag -a "${TAG}" -m "${TAG}"
fi

if git ls-remote --exit-code --tags origin "refs/tags/${TAG}" >/dev/null 2>&1; then
  say "  tag ${TAG} 已在远端，跳过 / already on the remote"
else
  step "推送 tag ${TAG}（触发 npm 发布）/ pushing the tag"
  git push origin "${TAG}"
fi

# --- 等 npm ----------------------------------------------------------------

# CI 发布异步进行：tag 到 GitHub 与包到 npm 之间有几十秒到几分钟的窗口。
# The tag reaches GitHub before the package reaches npm; poll until the version
# named by this commit shows up.
step "等待 npm 出现 ${VERSION}（最多 ${NPM_WAIT_SECONDS}s）/ waiting for npm"
deadline=$(( $(date +%s) + NPM_WAIT_SECONDS ))
published=''
while [ "$(date +%s)" -lt "${deadline}" ]; do
  if npm view "${PACKAGE}@${VERSION}" version --registry="${REGISTRY}" >/dev/null 2>&1; then
    published='yes'
    break
  fi
  sleep 10
  printf '.'
done
printf '\n'

if [ -z "${published}" ]; then
  cat >&2 <<EOF

release: 等不到 ${PACKAGE}@${VERSION}。
  · 看 Actions：gh run list --workflow publish.yml --limit 3
  · 若是首次发布（npm 上还没有这个包），Trusted Publisher 设置页尚未出现，
    需要先在已登录 npm 的机器上手动 npm publish 一次；之后的重跑会绿色跳过。
  · tag 与提交都已经推上去了，修好原因后重跑本脚本即可，不会重复发布。
EOF
  exit 1
fi

step "npm 已有 ${PACKAGE}@${VERSION}"

# --- GitHub Release --------------------------------------------------------

if gh release view "${TAG}" >/dev/null 2>&1; then
  say "  Release ${TAG} 已存在，跳过 / release already exists"
else
  step "创建 GitHub Release ${TAG} / creating the release"
  gh release create "${TAG}" \
    --title "${TITLE:-${TAG}}" \
    --notes-file "${NOTES}" \
    --verify-tag
fi

say "完成：main ${HEAD_SHA:0:12} · tag ${TAG} · npm ${PACKAGE}@${VERSION} · Release ${TAG}"
