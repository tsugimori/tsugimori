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

tty=no
if ( : </dev/tty >/dev/tty ) 2>/dev/null; then
  tty=yes
fi

confirm() {
  printf '%s [y/N] ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || return 1
  case "$answer" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

install_git() {
  command -v sudo >/dev/null 2>&1 || fail 'Git is missing and sudo is unavailable. Install Git and rerun the installer.'
  if command -v apt-get >/dev/null 2>&1; then
    install_command='sudo apt-get update && sudo apt-get install -y git'
    set -- apt-get install -y git
  elif command -v dnf >/dev/null 2>&1; then
    install_command='sudo dnf install -y git'
    set -- dnf install -y git
  else
    fail 'Git is missing and no supported package manager (apt-get or dnf) was found. Install Git and rerun the installer.'
  fi
  printf 'Git is required. The installer will run %s\n' "$install_command"
  if [ "$tty" = yes ]; then
    confirm 'Install Git?' || fail "Git is required. Run $install_command and rerun the installer."
    exec 8</dev/tty
  else
    exec 8</dev/null
  fi
  if [ "$1" = apt-get ]; then
    sudo apt-get update <&8 || fail "Git installation failed. Run $install_command and rerun the installer."
  fi
  sudo "$@" <&8 || fail "Git installation failed. Run $install_command and rerun the installer."
  exec 8<&-
  command -v git >/dev/null 2>&1 || fail 'Git is still missing from PATH after installation.'
}

suitable_node() {
  node_major=$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
  case "$node_major" in ''|*[!0-9]*) return 1 ;; esac
  [ "$node_major" -ge 24 ] || return 1
  PATH="$(dirname "$1"):$PATH" "$2" --version >/dev/null 2>&1
}

install_node() {
  [ "$(uname -s)" = Linux ] || fail 'Install Node.js 24 or later with Corepack. Runtime downloads are available on Linux.'
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail 'Install Node.js 24 or later with Corepack. Runtime downloads require x64 or arm64.' ;;
  esac
  node_dist=https://nodejs.org/dist
  printf 'Downloading and verifying Node.js 24 for Linux %s.\n' "$arch"
  curl -fsSL "$node_dist/latest-v24.x/SHASUMS256.txt" -o "$scratch/SHASUMS256.txt" ||
    fail 'Could not download Node.js 24 release checksums.'
  release=$(awk -v arch="$arch" '
    $2 ~ ("^node-v24\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.gz$") &&
      length($1) == 64 && $1 !~ /[^[:xdigit:]]/ { print $1, $2; count++ }
    END { if (count != 1) exit 1 }
  ' "$scratch/SHASUMS256.txt") || fail 'The Node.js 24 release checksum list is invalid or missing this archive.'
  archive=${release#* }
  version=${archive#node-}
  version=${version%-linux-*}
  curl -fsSL "$node_dist/$version/$archive" -o "$scratch/$archive" ||
    fail 'Could not download the Node.js 24 archive.'
  (cd "$scratch" && printf '%s\n' "$release" | sha256sum -c -) ||
    fail 'Node.js archive checksum verification failed.'
  mkdir "$scratch/node"
  tar -xzf "$scratch/$archive" -C "$scratch/node" --strip-components=1 --no-same-owner --no-same-permissions
  suitable_node "$scratch/node/bin/node" "$scratch/node/bin/corepack" ||
    fail 'The downloaded Node.js runtime or Corepack could not run.'
  if [ -d "$root/runtime" ]; then
    # Other features may already store data in runtime/.
    cp -a "$scratch/node/." "$root/runtime/"
  else
    mv -T "$scratch/node" "$root/runtime"
  fi
}

shell_quote() {
  case "$1" in
    ''|*[!a-zA-Z0-9_./-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}

unit_quote() {
  case "$1" in *'
'*) fail 'Systemd unit values cannot contain newlines.' ;; esac
  value=$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g')
  if [ "${2:-}" = exec ]; then
    value=$(printf '%s' "$value" | sed 's/\$/$$/g')
  fi
  case "$value" in
    ''|*[!a-zA-Z0-9_./-]*) printf '"%s"' "$value" ;;
    *) printf '%s' "$value" ;;
  esac
}

case "$root" in
  /*) ;;
  *) root=$PWD/$root ;;
esac
mkdir -p "$root"
root=$(cd "$root" && pwd -P)
if command -v flock >/dev/null 2>&1; then
  exec 9>"$root/.install.lock"
  flock 9
fi
scratch=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf "$scratch"' 0

node_path=$(command -v node || :)
corepack_path=$(command -v corepack || :)
if [ -z "$node_path" ] || [ -z "$corepack_path" ] || ! suitable_node "$node_path" "$corepack_path"; then
  node_path=$root/runtime/bin/node
  corepack_path=$root/runtime/bin/corepack
  if ! suitable_node "$node_path" "$corepack_path"; then
    install_node
  fi
fi
# Resolve relative PATH entries before changing into a slot or starting systemd.
case "$node_path" in /*) ;; *) node_path=$PWD/$node_path ;; esac
case "$corepack_path" in /*) ;; *) corepack_path=$PWD/$corepack_path ;; esac
tool_path=$(dirname "$node_path")
if [ "$tool_path" != "$(dirname "$corepack_path")" ]; then
  tool_path=$tool_path:$(dirname "$corepack_path")
fi
export PATH="$tool_path:$PATH"

command -v git >/dev/null 2>&1 || install_git
git check-ref-format "refs/heads/$branch" || fail 'Invalid Git branch name.'

app=$root/app
ws=$root/ws
mkdir -p "$app" "$ws"
if [ ! -e "$app/current" ]; then
  # Each step is skipped when done, so a rerun resumes an interrupted install.
  if [ ! -d "$app/repo.git" ]; then
    git clone --bare --branch "$branch" -- "$repo" "$app/repo.git"
  fi
  git --git-dir="$app/repo.git" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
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
    CI=1 "$corepack_path" pnpm install --frozen-lockfile
    CI=1 "$corepack_path" pnpm -s build
  )
  ln -s slots/a "$app/current"
fi

bootloader=$root/bootloader.mjs
cp "$app/current/packages/launcher/bootloader.mjs" "$scratch/bootloader.mjs"
mv -f "$scratch/bootloader.mjs" "$bootloader"

cli=$app/current/packages/cli/dist/index.js
remaining=$scratch/remaining
: >"$remaining"
setup_workspace() {
  "$node_path" --conditions=production "$cli" setup "$ws" --guided --yes --remaining-file "$remaining"
}
if [ "$tty" = yes ]; then
  setup_workspace </dev/tty >/dev/tty 2>/dev/tty || setup_failed=yes
else
  setup_workspace </dev/null || setup_failed=yes
fi
if [ "${setup_failed:-}" = yes ] && [ ! -s "$remaining" ]; then
  printf '%s --conditions=production %s setup %s --yes\n' \
    "$(shell_quote "$node_path")" "$(shell_quote "$cli")" "$(shell_quote "$ws")" >>"$remaining"
fi

start_command="PATH=$(shell_quote "$tool_path"):\"\$PATH\" $(shell_quote "$node_path") $(shell_quote "$bootloader")"
if [ "$branch" != main ]; then
  start_command="$start_command --branch $(shell_quote "$branch")"
fi
if [ "$service" = no ]; then
  service_state='skipped (--no-service)'
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  unit_dir=$HOME/.config/systemd/user
  mkdir -p "$unit_dir"
  exec_start="$(unit_quote "$node_path" exec) $(unit_quote "$bootloader" exec)"
  if [ "$branch" != main ]; then
    exec_start="$exec_start --branch $(unit_quote "$branch" exec)"
  fi
  unit_path=$(unit_quote "PATH=$PATH")
  cat >"$unit_dir/tsugimori.service" <<UNIT
[Unit]
Description=Tsugimori gateway

[Service]
ExecStart=$exec_start
Environment=$unit_path
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=90

[Install]
WantedBy=default.target
UNIT
  service_state='failed (systemd user service)'
  if systemctl --user daemon-reload; then
    if systemctl --user is-active --quiet tsugimori.service; then
      systemctl --user restart tsugimori.service && service_state='running (systemd user service)'
    else
      systemctl --user enable --now tsugimori.service && service_state='running (systemd user service)'
    fi
  fi
  if [ "$service_state" = 'running (systemd user service)' ] &&
    ! systemctl --user is-active --quiet tsugimori.service; then
    service_state='failed (systemd user service)'
  fi
  if [ "$service_state" = 'failed (systemd user service)' ]; then
    printf '%s\n' 'systemctl --user daemon-reload && systemctl --user enable --now tsugimori.service' >>"$remaining"
  fi
  service_user=$(id -un)
  linger=$(loginctl show-user "$service_user" -p Linger 2>/dev/null || :)
  if [ "$linger" != Linger=yes ] && [ "$linger" != yes ]; then
    linger_command="sudo loginctl enable-linger $(shell_quote "$service_user")"
    if [ "$tty" = yes ] && confirm "Keep the service running after logout by running $linger_command?" &&
      sudo loginctl enable-linger "$service_user" </dev/tty >/dev/tty 2>/dev/tty; then
      :
    else
      printf '%s\n' "$linger_command" >>"$remaining"
    fi
  fi
else
  service_state='manual (systemd user manager unavailable)'
fi

case "$service_state" in
  skipped*|manual*) printf '%s\n' "$start_command" >>"$remaining" ;;
esac

slot=$(cd "$app/current" && pwd -P)
sha=$(git -C "$slot" rev-parse HEAD)
printf 'Root: %s\nSlot: %s\nSHA: %s\nService: %s\n' "$root" "${slot##*/}" "$sha" "$service_state"
if [ -s "$remaining" ]; then
  printf 'Remaining steps\n'
  sed 's/^/  /' "$remaining"
else
  printf 'Installation complete.\n'
fi
if [ "${setup_failed:-}" = yes ] || [ "$service_state" = 'failed (systemd user service)' ]; then
  exit 1
fi
