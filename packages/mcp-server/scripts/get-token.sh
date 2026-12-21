#!/usr/bin/env bash
#
# Authenticate against the Polyratings backend and print a JWT.
#
# Usage:
#   ./scripts/get-token.sh
#
# The printed token can be set as POLYRATINGS_ADMIN_TOKEN in your
# .cursor/mcp.json (or exported in your shell) to give the MCP server
# admin access.

set -euo pipefail

BACKEND_URL="${POLYRATINGS_BACKEND_URL:-https://api-prod.polyratings.org}"

if [[ $# -ne 0 ]]; then
    echo "This script no longer accepts positional credentials for security reasons." >&2
    echo "Run without arguments and enter credentials at the prompt." >&2
    exit 1
fi

if [[ ! -t 0 ]]; then
    echo "This script must be run in an interactive terminal (TTY)." >&2
    echo "Run it directly in a shell where you can enter credentials." >&2
    exit 1
fi

for cmd in curl jq; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "Required command '$cmd' is not installed or not on PATH." >&2
        exit 1
    fi
done

read -rp "Username: " USERNAME
read -rsp "Password: " PASSWORD
echo

# Build and send the body over a pipe, reading credentials from the environment,
# so the password never appears in any process's arguments (visible in `ps`).
RESPONSE=$(PR_USERNAME="$USERNAME" PR_PASSWORD="$PASSWORD" \
    jq -n '{ username: env.PR_USERNAME, password: env.PR_PASSWORD }' |
    curl -sS -X POST "${BACKEND_URL}/auth.login" \
        -H "Content-Type: application/json" \
        --data-binary @-) || {
    echo "Request to ${BACKEND_URL}/auth.login failed (see the curl error above)." >&2
    exit 1
}
unset PASSWORD

# tRPC wraps the result in {"result":{"data":"<jwt>"}}
# `|| true` keeps set -e from exiting before the "Login failed" message below.
TOKEN=$(jq -r '.result.data // empty' <<<"$RESPONSE" 2>/dev/null || true)

if [[ -z "$TOKEN" ]]; then
    echo "Login failed. Response from backend:" >&2
    echo "$RESPONSE" >&2
    exit 1
fi

echo ""
echo "Token (expires in 2 hours):"
echo "$TOKEN"
echo ""
echo "To use with Cursor, add to .cursor/mcp.json:"
echo "  \"POLYRATINGS_ADMIN_TOKEN\": \"$TOKEN\""
