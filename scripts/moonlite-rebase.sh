#!/usr/bin/env bash
# Rebase the MoonLite fork onto a VS Code OSS stable tag.
# Export http_proxy/https_proxy first when GitHub is not directly reachable.
set -euo pipefail

tag="${1:-1.109.5}"
branch="${2:-moonlite-main}"

git rev-parse --verify HEAD >/dev/null
git remote get-url upstream >/dev/null

git fetch --depth=1 --filter=blob:none upstream "refs/tags/${tag}:refs/tags/${tag}"
git fetch --depth=1 --filter=blob:none upstream "refs/tags/${tag}:refs/heads/upstream/${tag}"
git rebase "upstream/${tag}" "${branch}"

echo "Rebased ${branch} onto VS Code ${tag}."
echo "Next: npm ci && npm run compile && npm run test-node"
