#!/bin/sh
set -eu

root=$HOME/tsugimori
repo=https://github.com/tsugimori/tsugimori.git
branch=main
service=yes
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir|--repo|--branch)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf 'A value is required for %s.\n' "$1" >&2
        exit 1
      fi
      case "$1" in
        --dir) root=$2 ;;
        --repo) repo=$2 ;;
        --branch) branch=$2 ;;
      esac
      shift 2 ;;
    --no-service) service=no; shift ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; exit 1 ;;
  esac
done

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

node_path=$(command -v node) || fail 'Install Node.js 24 or later.'
node_major=$("$node_path" -p 'process.versions.node.split(".")[0]') ||
  fail 'Install Node.js 24 or later.'
case "$node_major" in
  ''|*[!0-9]*) fail 'Install Node.js 24 or later.' ;;
esac
[ "$node_major" -ge 24 ] || fail 'Install Node.js 24 or later.'
command -v git >/dev/null 2>&1 || fail 'Install Git.'
command -v corepack >/dev/null 2>&1 || fail 'Install Corepack.'
git check-ref-format "refs/heads/$branch" || fail 'Invalid Git branch name.'

shell_quote() {
  case "$1" in
    ''|*[!a-zA-Z0-9_./-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}

unit_quote() {
  case "$1" in
    ''|*[!a-zA-Z0-9_./-]*)
      printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g; s/\$/$$/g')" ;;
    *) printf '%s' "$1" ;;
  esac
}

case "$root" in
  /*) ;;
  *) root=$PWD/$root ;;
esac
mkdir -p "$root"
root=$(cd "$root" && pwd -P)
app=$root/app
ws=$root/ws
mkdir -p "$app" "$ws"
if [ ! -e "$app/current" ]; then
  # Each step is skipped when done, so a rerun resumes an interrupted install.
  if [ ! -d "$app/repo.git" ]; then
    git clone --bare --branch "$branch" -- "$repo" "$app/repo.git"
    git --git-dir="$app/repo.git" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  fi
  git --git-dir="$app/repo.git" fetch origin
  sha=$(git --git-dir="$app/repo.git" rev-parse "refs/remotes/origin/$branch^{commit}")
  git --git-dir="$app/repo.git" worktree prune
  for name in a b; do
    if [ ! -d "$app/slots/$name" ]; then
      git --git-dir="$app/repo.git" worktree add --detach "$app/slots/$name" "$sha"
    fi
  done
  (
    cd "$app/slots/a"
    git checkout --detach "$sha"
    git clean -ffdx
    CI=1 corepack pnpm install --frozen-lockfile
    CI=1 corepack pnpm -s build
  )
  ln -s slots/a "$app/current"
fi

bootloader=$root/bootloader.mjs
bootloader_tmp=$(mktemp "$root/.bootloader.XXXXXXXX")
trap 'rm -f "$bootloader_tmp"' 0
cp "$app/current/packages/launcher/bootloader.mjs" "$bootloader_tmp"
mv -f "$bootloader_tmp" "$bootloader"

cli=$app/current/packages/cli/dist/index.js
if [ ! -f "$ws/tsugimori.json" ]; then
  if ( : </dev/tty ) 2>/dev/null; then
    "$node_path" --conditions=production "$cli" setup "$ws" </dev/tty
  else
    printf 'To set up the workspace, run:\n  %s --conditions=production %s setup %s\n' \
      "$(shell_quote "$node_path")" "$(shell_quote "$cli")" "$(shell_quote "$ws")"
  fi
fi

if [ "$service" = no ]; then
  service_state='skipped (--no-service)'
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  unit_dir=$HOME/.config/systemd/user
  mkdir -p "$unit_dir"
  exec_start="$(unit_quote "$node_path") $(unit_quote "$bootloader")"
  if [ "$branch" != main ]; then
    exec_start="$exec_start --branch $(unit_quote "$branch")"
  fi
  cat >"$unit_dir/tsugimori.service" <<UNIT
[Unit]
Description=Tsugimori gateway

[Service]
ExecStart=$exec_start
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=90

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  if systemctl --user is-active --quiet tsugimori.service; then
    systemctl --user restart tsugimori.service
  else
    systemctl --user enable --now tsugimori.service
  fi
  service_state='running (systemd user service)'
  service_user=${USER:-$(id -un)}
  linger=$(loginctl show-user "$service_user" -p Linger 2>/dev/null || :)
  if [ "$linger" != Linger=yes ] && [ "$linger" != yes ]; then
    printf 'To run the service when logged out, run: sudo loginctl enable-linger %s\n' \
      "$(shell_quote "$service_user")"
  fi
else
  service_state='manual (systemd user manager unavailable)'
fi

if [ "$service_state" != 'running (systemd user service)' ]; then
  printf 'To start Tsugimori, run:\n  %s %s' \
    "$(shell_quote "$node_path")" "$(shell_quote "$bootloader")"
  if [ "$branch" != main ]; then
    printf ' --branch %s' "$(shell_quote "$branch")"
  fi
  printf '\n'
fi

slot=$(cd "$app/current" && pwd -P)
sha=$(git -C "$slot" rev-parse HEAD)
printf 'Root: %s\nSlot: %s\nSHA: %s\nService: %s\n' "$root" "${slot##*/}" "$sha" "$service_state"
