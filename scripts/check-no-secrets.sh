#!/bin/sh
# Pre-commit guard: refuse to commit anything that looks like a CoinGecko key
# or a populated COINGECKO_API_KEY assignment. Leaked keys = disqualification.
if git diff --cached --no-color | grep -E "x-cg-(pro|demo)-api-key['\"]?\s*[:=]\s*['\"]?[A-Za-z0-9_-]{8,}|COINGECKO_API_KEY\s*=\s*[A-Za-z0-9_-]{8,}" > /dev/null; then
  echo "BLOCKED: staged changes look like they contain an API key." >&2
  exit 1
fi
exit 0
