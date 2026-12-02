#!/usr/bin/env bash
#
# Wrapper around db/seeds/admin.ts.
# Cleans all operational/user/store records in the target database and seeds
# a single platform super_admin account.
#
# Connection resolution order:
#   1. DATABASE_URL from the caller's environment
#   2. MIGRATION_DATABASE_URL from server/.env (for remote/Render DBs)
#   3. Local Docker database via db/scripts/_lib.sh
#
# Usage:
#   npm run db:seed:admin
#   npm run db:seed:admin -- --local
#   npm run db:seed:admin -- --email=admin@example.com --password=secret --name="Admin"
#   npm run db:seed:admin -- --dry-run
#   npm run db:seed:admin -- --yes
#   DATABASE_URL="postgres://..." npm run db:seed:admin

set -e

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SELF_DIR/../.." && pwd)"

USE_LOCAL=0
FORWARD_ARGS=()
for arg in "$@"; do
    if [ "$arg" = "--local" ]; then
        USE_LOCAL=1
    else
        FORWARD_ARGS+=("$arg")
    fi
done

if [ "$USE_LOCAL" != "1" ]; then
    if [ -n "${DATABASE_URL:-}" ]; then
        exec node "$SELF_DIR/../seeds/admin.ts" "${FORWARD_ARGS[@]}"
    fi

    ENV_FILE="$REPO_ROOT/server/.env"
    if [ -f "$ENV_FILE" ]; then
        set -a
        # shellcheck disable=SC1090
        source "$ENV_FILE"
        set +a

        if [ -n "${MIGRATION_DATABASE_URL:-}" ]; then
            export DATABASE_URL="$MIGRATION_DATABASE_URL"
            exec node "$SELF_DIR/../seeds/admin.ts" "${FORWARD_ARGS[@]}"
        fi
    fi
fi

. "$SELF_DIR/_lib.sh"
require_docker
[ "$(container_state)" = "running" ] || die "the local database is not running. Run: npm run db:up"
export DATABASE_URL="$OWNER_URL"
exec node "$SELF_DIR/../seeds/admin.ts" "${FORWARD_ARGS[@]}"

