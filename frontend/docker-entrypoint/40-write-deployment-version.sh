#!/bin/sh
set -eu

commit=${SOURCE_COMMIT:-local}
branch=${COOLIFY_BRANCH:-local}

case "$commit" in
  *[!A-Za-z0-9._-]*|'') commit=unknown ;;
esac
case "$branch" in
  *[!A-Za-z0-9._/-]*|'') branch=local ;;
esac

printf '{"commit":"%s","branch":"%s"}\n' "$commit" "$branch" > /usr/share/nginx/html/version.json
