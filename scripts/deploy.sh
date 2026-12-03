#!/bin/bash
# Local build + package, optionally publish.
# Usage:
#   ./scripts/deploy.sh                # build + package -> quoll.vsix in repo root
#   ./scripts/deploy.sh --publish      # also runs `vsce publish` (needs VSCE_PAT + publisher set up)
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> Installing extension deps..."
pnpm install --frozen-lockfile

echo "==> Building (webview + extension + esbuild bundle)..."
pnpm build

echo "==> Packaging .vsix..."
# Pin README images to the release tag, as publish.yml does: vsce's default
# raw/HEAD tracks main, so an image later removed on main would break the page.
IMAGE_BASE="https://github.com/mtskf/quoll/raw/v$(node -p "require('./package.json').version")/"
pnpm exec vsce package --no-dependencies --baseImagesUrl "$IMAGE_BASE" -o quoll.vsix
node scripts/verify-vsix-image-base.mjs quoll.vsix "$IMAGE_BASE"

echo "==> Auditing .vsix contents..."
# Gate the local publish on the same allowlist CI uses. Mirrors
# .github/workflows/publish.yml's "Audit .vsix contents" step.
VSIX_FILE="quoll.vsix"
node scripts/audit-vsix.mjs "$VSIX_FILE"

if [[ "${1:-}" == "--publish" ]]; then
  echo "==> Publishing to VS Code Marketplace..."
  pnpm exec vsce publish --no-dependencies --packagePath "$VSIX_FILE"
else
  echo ""
  echo "Done. quoll.vsix created in repo root."
  echo "Run with --publish flag to publish to the Marketplace (requires VSCE_PAT + publisher in package.json)."
fi
