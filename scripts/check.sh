#!/usr/bin/env bash
# Everything that must pass before a commit. No dependencies beyond node and git.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

echo "=== [1/3] Tests ==="
node --test 'tests/**/*.test.mjs' 2>&1 | tail -12

echo "=== [2/3] Leftovers ==="
# Placeholders and debug leftovers are cheap to spot here and expensive to
# explain in a diff. The patterns are spelled with a character class so this
# file does not match itself — a self-referential gate fails on its own source
# and then gets disabled, which is worse than not having it.
SELF='scripts/check.sh'
if git ls-files -z | xargs -0 grep -nE 'console\.log\("DEBU[G]|debugge[r];|FIXM[E]' -- 2>/dev/null | grep -v "^$SELF:"; then
  echo 'Error: debug leftovers found.' >&2
  exit 1
fi
echo 'clean'

echo "=== [3/3] Secrets and private paths ==="
# Keys: the shapes providers actually hand out.
if git ls-files -z | xargs -0 grep -nE 'sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}' -- 2>/dev/null; then
  echo 'Error: something that looks like a key is tracked.' >&2
  exit 1
fi
# Absolute home paths leak the author's machine into every clone.
if git ls-files -z | xargs -0 grep -nE '/home/[a-z]+/|/Users/[A-Za-z0-9]+/|C:\\\\Users' -- 2>/dev/null; then
  echo 'Error: absolute personal paths found; use ~ or $HOME.' >&2
  exit 1
fi
echo 'clean'

echo 'All checks passed.'
