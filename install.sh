#!/bin/sh
set -eu

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

boolean() {
  case "$2" in
    1|yes|true) printf 'yes' ;;
    0|no|false|'') printf 'no' ;;
    *) fail "$1 must be yes or no." ;;
  esac
}

root=${TSUGIMORI_DIR:-}
runner_url=
runner_code=
default_repo=https://github.com/tsugimori/tsugimori.git
repo=${TSUGIMORI_REPO:-$default_repo}
repo_given=no
if [ -n "${TSUGIMORI_REPO:-}" ]; then repo_given=yes; fi
ref=${TSUGIMORI_VERSION:-}
browser=${TSUGIMORI_BROWSER:-}
sandbox=${TSUGIMORI_SANDBOX:-}
sandbox_flag=no
yes=${TSUGIMORI_YES:-}
no_onboard=${TSUGIMORI_NO_ONBOARD:-}
dry_run=${TSUGIMORI_DRY_RUN:-}
no_service=${TSUGIMORI_NO_SERVICE:-}
no_runner=${TSUGIMORI_NO_RUNNER:-}
runner_tools=${TSUGIMORI_RUNNER_TOOLS:-}
runner_git_name=${TSUGIMORI_RUNNER_GIT_NAME:-}
runner_git_email=${TSUGIMORI_RUNNER_GIT_EMAIL:-}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir|--repo|--version|--sandbox|--runner-tools|--runner-git-name|--runner-git-email)
      case "${2:-}" in ''|-*) fail "A value is required for $1." ;; esac
      case "$1" in
        --dir) root=$2 ;;
        --repo) repo=$2; repo_given=yes ;;
        --version) ref=$2 ;;
        --sandbox) sandbox=$2; sandbox_flag=yes ;;
        --runner-tools) runner_tools=$2 ;;
        --runner-git-name) runner_git_name=$2 ;;
        --runner-git-email) runner_git_email=$2 ;;
      esac
      shift 2 ;;
    --runner)
      case "${2:-}" in ''|-*) fail 'A gateway URL and a pairing code are required for --runner.' ;; esac
      case "${3:-}" in ''|-*) fail 'A gateway URL and a pairing code are required for --runner.' ;; esac
      runner_url=$2; runner_code=$3
      shift 3 ;;
    -y|--yes) yes=yes; shift ;;
    --no-onboard) no_onboard=yes; shift ;;
    --dry-run) dry_run=yes; shift ;;
    --browser) browser=yes; shift ;;
    --no-browser) browser=no; shift ;;
    --no-service) no_service=yes; shift ;;
    --no-runner) no_runner=yes; shift ;;
    *) fail "Unknown option: $1" ;;
  esac
done

# gh and glab for the runner image; without a value runner connect asks on a
# terminal and installs none otherwise.
case "$runner_tools" in
  ''|none|gh|glab|gh,glab|glab,gh) ;;
  *) fail '--runner-tools must be none, gh, glab or gh,glab.' ;;
esac
tools_flag=
if [ -n "$runner_tools" ]; then tools_flag="--tools $runner_tools"; fi

runner=no
if [ -n "$runner_url" ]; then
  # A runner machine gets the runtime and app slots only: no workspace,
  # gateway, browser, or bootloader. Its jobs run in rootless Podman.
  runner=yes
  root=${root:-$HOME/tsugimori-runner}
  browser=no
  case "$sandbox" in
    ''|podman) sandbox=podman; sandbox_flag=yes ;;
    *) fail 'A runner uses rootless Podman; --sandbox must be podman.' ;;
  esac
fi
root=${root:-$HOME/tsugimori}
yes=$(boolean TSUGIMORI_YES "$yes")
no_onboard=$(boolean TSUGIMORI_NO_ONBOARD "$no_onboard")
dry_run=$(boolean TSUGIMORI_DRY_RUN "$dry_run")
no_service=$(boolean TSUGIMORI_NO_SERVICE "$no_service")
no_runner=$(boolean TSUGIMORI_NO_RUNNER "$no_runner")
runner_unit=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/tsugimori-runner.service
if [ -n "$browser" ]; then
  browser=$(boolean TSUGIMORI_BROWSER "$browser")
fi
case "$sandbox" in
  ''|podman|bubblewrap) ;;
  *) fail 'Sandbox must be podman or bubblewrap (--sandbox or TSUGIMORI_SANDBOX).' ;;
esac

tty=no
if [ -t 1 ] && ( : </dev/tty >/dev/tty ) 2>/dev/null; then
  tty=yes
fi

confirm() {
  printf '%s ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || return 1
  case "$answer" in
    y|Y|yes|YES|Yes) return 0 ;;
    '') [ "$2" = yes ] ;;
    *) return 1 ;;
  esac
}

if [ -z "$browser" ]; then
  browser=no
  if [ "$yes" = yes ] || [ "$tty" = yes ]; then
    browser=yes
    if [ "$yes" = no ] && [ "$dry_run" = no ] &&
      ! confirm 'Set up the Chromium browser? [Y/n]' yes; then
      browser=no
    fi
  fi
fi

suitable_node() {
  [ -x "$1" ] && [ -x "$2" ] || return 1
  runtime_bin=$(dirname "$1")
  case "$(readlink -f "$1")" in "$runtime_bin/"*) ;; *) return 1 ;; esac
  case "$(readlink -f "$2")" in "$(dirname "$runtime_bin")/"*) ;; *) return 1 ;; esac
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
  [ ! -L "$root/runtime" ] && [ ! -L "$root/runtime/bin" ] ||
    fail 'The private runtime and its bin directory must be real directories.'
  if [ -d "$root/runtime" ]; then
    # Other features may already store data in runtime/.
    # Replace files even if the gateway is still running the previous executable.
    cp -a --remove-destination "$scratch/node/." "$root/runtime/"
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
root=$(readlink -m -- "$root")
app=$root/app
ws=$root/ws
node_path=$root/runtime/bin/node
corepack_path=$root/runtime/bin/corepack
tool_path=$root/runtime/bin
bootloader=$root/bootloader.mjs
unit_dir=$HOME/.config/systemd/user
unit=$unit_dir/tsugimori.service

configured_sandbox() {
  config_script='
    const { exec } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    // Provision the first preferred backend. The default list starts with Podman.
    // A workspace the gateway has not started on yet may still hold one kind as a string.
    if (exec) console.log([exec.kind ?? "podman"].flat()[0] === "podman" ? "podman" : "bubblewrap");
  '
  "$node_path" -e "$config_script" "$ws/tsugimori.json" 2>/dev/null ||
    node -e "$config_script" "$ws/tsugimori.json" 2>/dev/null
}

sandbox_config=
linux=no
if [ "$(uname -s)" = Linux ]; then
  linux=yes
  if [ "$sandbox_flag" = no ] && [ -f "$ws/tsugimori.json" ]; then
    sandbox=$(configured_sandbox) || fail 'Could not read the existing sandbox configuration. Select a backend with --sandbox.'
  else
    if [ -z "$sandbox" ]; then
      sandbox=podman
      if [ "$tty" = yes ] && [ "$yes" = no ]; then
        printf 'Sandbox backend [podman/bubblewrap, default podman] ' >/dev/tty
        IFS= read -r answer </dev/tty || answer=
        case "$answer" in
          '') ;;
          podman|bubblewrap) sandbox=$answer ;;
          *) fail 'Sandbox must be podman or bubblewrap.' ;;
        esac
      fi
    fi
    sandbox_config=$sandbox
  fi
else
  sandbox=
fi

service_user=
service_uid=
missing_subids=
subid_flags=
subid_status='skipped'
read_subids() {
  service_user=$(id -un)
  service_uid=$(id -u)
  missing_subids=
  for name in subuid subgid; do
    if [ "$(awk -F: -v user="$service_user" -v uid="$service_uid" \
      '$1 == user || $1 == uid { print "yes"; exit }' "/etc/$name" 2>/dev/null || :)" != yes ]; then
      missing_subids="${missing_subids:+$missing_subids, }$name"
      subid_flags="$subid_flags --add-${name}s 100000-165535"
    fi
  done
  if [ -n "$missing_subids" ]; then
    subid_status="missing for $service_user, will add: $missing_subids"
  else
    subid_status="already present for $service_user"
  fi
}

system_packages=
add_system_package() {
  system_packages="${system_packages:+$system_packages, }$1"
}
git --version >/dev/null 2>&1 || add_system_package git
ffmpeg -version >/dev/null 2>&1 || add_system_package ffmpeg
case "$sandbox" in
  podman)
    podman --version >/dev/null 2>&1 || add_system_package podman
    if ! command -v newuidmap >/dev/null 2>&1; then
      if ! apt-get --version >/dev/null 2>&1 && dnf --version >/dev/null 2>&1; then
        add_system_package shadow-utils
      else
        add_system_package uidmap
      fi
    fi
    passt --version >/dev/null 2>&1 || add_system_package passt
    read_subids ;;
  bubblewrap)
    bwrap --version >/dev/null 2>&1 || add_system_package bubblewrap ;;
esac
if [ "$browser" = yes ]; then
  add_system_package 'Chromium libraries (if missing)'
fi
runtime_action='install a verified Node.js 24 release with Corepack'
if suitable_node "$node_path" "$corepack_path"; then
  runtime_action='use the installed private Node.js and Corepack'
fi
if [ -n "$ref" ]; then
  revision=$ref
elif [ -e "$app/current" ]; then
  revision='current installed revision'
else
  revision=main
fi
service_plan='skipped (--no-service)'
linger_plan='skipped (--no-service)'
if [ "$no_service" = no ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    service_plan=$unit
    linger_plan='enable for the service user, if needed'
  else
    service_plan='manual (systemd user manager unavailable)'
    linger_plan='skipped (systemd user manager unavailable)'
  fi
fi

printf 'Install plan\n'
printf '  System packages: %s\n' "${system_packages:-none missing}"
printf '  Chromium browser: %s\n' "$browser"
printf '  Sandbox backend: %s\n' "${sandbox:-none}"
printf '  Subordinate IDs: %s\n' "$subid_status"
if [ -n "$subid_flags" ]; then
  printf '  Subordinate ID command: usermod%s -- %s\n' "$subid_flags" "$(shell_quote "$service_user")"
fi
printf '  Private runtime: %s (%s)\n' "$node_path" "$runtime_action"
printf '  App: %s (%s from %s)\n' "$app" "$revision" "$repo"
if [ "$runner" = yes ]; then
  printf '  Runner: %s (data in %s)\n' "$runner_url" "$root/runner"
  printf '  Runner service: tsugimori-runner.service, installed by runner connect\n'
else
  printf '  Workspace: %s\n' "$ws"
  if [ "$no_onboard" = yes ] || [ "$yes" = yes ] || [ "$tty" = no ]; then
    printf '  Setup wizards: skipped\n'
  else
    printf '  Setup wizards: offer missing platform and agent setup\n'
  fi
  printf '  User service: %s\n  Linger: %s\n' "$service_plan" "$linger_plan"
  if [ "$no_runner" = yes ]; then
    printf '  Gateway-host runner: skipped (--no-runner)\n'
  elif [ -f "$HOME/tsugimori-runner/runner.json" ] && [ -f "$runner_unit" ]; then
    printf '  Gateway-host runner: keep the paired runner in %s\n' "$HOME/tsugimori-runner"
  else
    printf '  Gateway-host runner: pair with the gateway once its service runs\n'
  fi
fi
if [ "$dry_run" = yes ]; then exit 0; fi
if [ "$tty" = yes ] && [ "$yes" = no ] &&
  ! confirm 'Proceed with installation? [y/N]' no; then
  printf 'Installation cancelled.\n'
  exit 0
fi

mkdir -p "$root"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$root/.install.lock"
  flock 9
fi
scratch=$(mktemp -d "$root/.install.XXXXXXXX")
unit_temp=
trap 'rm -rf "$scratch"; if [ -n "$unit_temp" ]; then rm -f "$unit_temp"; fi' 0

if ! suitable_node "$node_path" "$corepack_path"; then
  install_node
fi
export PATH="$tool_path:$PATH"

if [ "$linux" = yes ] && [ "$sandbox_flag" = no ] && [ -f "$ws/tsugimori.json" ]; then
  sandbox=$(configured_sandbox) || fail 'Could not read the existing sandbox configuration. Select a backend with --sandbox.'
  sandbox_config=
fi
if [ "$sandbox" = podman ]; then
  service_user=$(id -un)
  service_uid=$(id -u)
fi

git_repo() {
  git --git-dir="$app/repo.git" "$@"
}

# A re-run keeps the origin of the existing app/repo.git unless --repo names
# another repository; then it fetches that one first, so a failed fetch keeps
# the old origin, and drops the old repository's branches and tags.
clone_repo() {
  mkdir -p "$app"
  if [ ! -d "$app/repo.git" ]; then
    git clone --bare -- "$repo" "$scratch/repo.git"
    mv -T "$scratch/repo.git" "$app/repo.git"
  elif [ "$repo_given" = yes ]; then
    current_repo=$(git_repo remote get-url origin 2>/dev/null || :)
    if [ "$current_repo" != "$repo" ]; then
      printf 'Changing the Tsugimori repository: %s -> %s\n' "${current_repo:-none}" "$repo"
      git_repo fetch --prune --prune-tags -- "$repo" \
        '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*' ||
        fail "Could not fetch $repo; the repository stays $current_repo."
      if [ -n "$current_repo" ]; then
        git_repo remote set-url origin "$repo"
      else
        git_repo remote add origin "$repo"
      fi
      git_repo config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
    fi
  fi
}

# Resolves the selected ref to a commit once, so the package planner and the
# installed slot come from the same commit.
resolved=no
resolve_version() {
  if [ "$resolved" = yes ]; then return 0; fi
  clone_repo
  git check-ref-format "refs/heads/$ref" || fail 'Invalid Git version ref.'
  git_repo config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  git_repo fetch --tags origin
  case "$ref" in
    refs/heads/*) candidate=refs/remotes/origin/${ref#refs/heads/} ;;
    refs/tags/*) candidate=$ref ;;
    *) candidate=refs/remotes/origin/$ref ;;
  esac
  if sha=$(git_repo rev-parse --verify --end-of-options "$candidate^{commit}" 2>/dev/null); then
    case "$candidate" in refs/remotes/origin/*) branch=${candidate#refs/remotes/origin/} ;; esac
  elif sha=$(git_repo rev-parse --verify --end-of-options "refs/tags/$ref^{commit}" 2>/dev/null); then
    :
  else
    case "$ref" in
      ''|*[!0-9a-fA-F]*) fail "Git version not found: $ref" ;;
    esac
    if ! sha=$(git_repo rev-parse --verify --end-of-options "$ref^{commit}" 2>/dev/null); then
      git_repo fetch --no-tags origin "$ref" || fail "Git version not found: $ref"
      sha=$(git_repo rev-parse --verify 'FETCH_HEAD^{commit}')
    fi
  fi
  resolved=yes
}

# Prints owner/name for a GitHub repository URL, or nothing.
github_slug() {
  slug=$(printf '%s\n' "$1" |
    sed -n -E 's#^(https://(www\.)?github\.com/|ssh://git@github\.com/|git@github\.com:)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/?$#\3#p')
  printf '%s' "${slug%.git}"
}

planner_path=packages/core/src/system-setup.ts
download_planner() {
  planner=$scratch/system-setup.ts
  curl -fsSL "https://raw.githubusercontent.com/$1/$2/$planner_path" -o "$planner" ||
    fail "Could not download the Tsugimori system package planner for version $3."
}

# Installs Git alone, so the planner of the selected version can be read from
# a --repo that only Git can reach; the planner then installs the rest.
git_installed=
install_git() {
  printf 'Installing Git to read version %s from %s.\n' "$ref" "$repo"
  if apt-get --version >/dev/null 2>&1; then
    set -- 'export DEBIAN_FRONTEND=noninteractive; apt-get update >&2 && apt-get install -y git >&2'
  elif dnf --version >/dev/null 2>&1; then
    set -- 'dnf install -y git >&2'
  else
    fail "Install git first, then use --repo to select a version: reading $ref from $repo needs Git."
  fi
  # The same user check as the planner, which also asks for sudo only when needed.
  if [ "$("$node_path" -p 'process.getuid()')" != 0 ]; then set -- sudo /bin/sh -c "$1"; else set -- /bin/sh -c "$1"; fi
  if [ "$tty" = yes ]; then "$@" </dev/tty; else "$@" </dev/null; fi &&
    git --version >/dev/null 2>&1 ||
    fail "Install git first, then use --repo to select a version: reading $ref from $repo needs Git."
  git_installed=git
}

# The shared planner also runs on hosts that do not have Git yet. An installer
# run from a checkout uses the checkout's planner. With --version the planner
# comes from that version: from GitHub for the official repository or a GitHub
# --repo without Git, else from the --repo repository, installing Git first
# when it is missing. Without --version it comes from the official main branch.
branch=main
planner=
case "$0" in install.sh|*/install.sh) planner=$(dirname "$0")/$planner_path ;; esac
if [ -f "$planner" ]; then
  :
elif [ -z "$ref" ]; then
  download_planner tsugimori/tsugimori main main
else
  case "/$ref/" in
    *//*|*/./*|*/../*) fail 'Invalid Git version ref.' ;;
  esac
  slug=
  if [ "$repo" = "$default_repo" ]; then
    slug=tsugimori/tsugimori
  elif ! git --version >/dev/null 2>&1; then
    slug=$(github_slug "$repo")
    if [ -z "$slug" ]; then install_git; fi
  fi
  if [ -n "$slug" ]; then
    download_planner "$slug" "$("$node_path" -p 'process.argv[1].split("/").map(encodeURIComponent).join("/")' -- "$ref")" "$ref"
  else
    resolve_version
    planner=$scratch/system-setup.ts
    git_repo show "$sha:$planner_path" >"$planner" 2>/dev/null ||
      fail "Version $ref has no system package planner ($planner_path)."
  fi
fi
install_packages() {
  "$node_path" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    try {
      const [path, browser, sandbox, tty, user, uid] = process.argv.slice(1);
      const { installSystemPackages } = await import(pathToFileURL(path));
      const { names, subids } = await installSystemPackages({
        browser: browser === "yes", sandbox, terminal: tty === "yes", user, uid,
      });
      console.log(names.join(", ") + "|" + subids);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  ' "$planner" "$browser" "$sandbox" "$tty" "$service_user" "$service_uid"
}
if [ "$tty" = yes ]; then
  system_result=$(install_packages </dev/tty)
else
  system_result=$(install_packages </dev/null)
fi
installed=${system_result%%|*}
if [ -n "$git_installed" ]; then installed="git${installed:+, $installed}"; fi
subids_added=${system_result#*|}

clone_repo
if [ "$runner" = no ]; then mkdir -p "$ws"; fi
if [ ! -e "$app/current" ] || [ -n "$ref" ]; then
  ref=${ref:-main}
  resolve_version

  active=
  if [ -e "$app/current" ]; then active=$(cd "$app/current" && pwd -P); fi
  if [ -z "$active" ] || [ "$(git -C "$active" rev-parse HEAD)" != "$sha" ]; then
    git_repo worktree prune
    for name in a b; do
      if [ ! -d "$app/slots/$name" ]; then
        git_repo worktree add --detach "$app/slots/$name" "$sha"
      fi
    done
    slot=a
    if [ "$active" = "$app/slots/a" ]; then slot=b; fi
    (
      cd "$app/slots/$slot"
      git checkout --detach "$sha"
      git clean -ffdx
      CI=1 "$corepack_path" pnpm install --frozen-lockfile
      CI=1 "$corepack_path" pnpm -s build
    )
    ln -s "slots/$slot" "$scratch/current"
    mv -Tf "$scratch/current" "$app/current"
  fi
  git_repo config tsugimori.branch "$branch"
else
  branch=$(git_repo config --get tsugimori.branch ||
    git_repo symbolic-ref --short HEAD || printf 'main')
fi

if [ "$runner" = yes ]; then
  # Pairs with the gateway and installs tsugimori-runner.service, which runs
  # from app/current; the runner updates its own slots (docs/runners.md).
  cli=$app/current/packages/cli/dist/index.js
  # The runner's git identity: the flags, else asked on a terminal with the
  # machine's global git identity as the default.
  connect() {
    set -- runner connect "$runner_url" "$runner_code" --dir "$root/runner" $tools_flag
    if [ -n "$runner_git_name" ]; then set -- "$@" --git-name "$runner_git_name"; fi
    if [ -n "$runner_git_email" ]; then set -- "$@" --git-email "$runner_git_email"; fi
    "$node_path" --conditions=production "$cli" "$@"
  }
  if [ "$tty" = yes ]; then
    connect </dev/tty >/dev/tty 2>/dev/tty || connect_failed=yes
  else
    connect </dev/null || connect_failed=yes
  fi
  slot=$(cd "$app/current" && pwd -P)
  printf 'Install summary\n'
  printf '  System packages installed: %s\n' "${installed:-none}"
  printf '  Subordinate IDs added: %s\n' "${subids_added:-none}"
  printf '  Private runtime: %s (%s)\n' "$node_path" "$("$node_path" --version)"
  printf '  App: %s\n  Slot: %s\n  SHA: %s\n' "$app" "${slot##*/}" "$(git -C "$slot" rev-parse HEAD)"
  if [ "${connect_failed:-}" = yes ]; then
    printf 'Remaining steps\n  Ask the owner for a new code with /setup add runner, then run:\n'
    printf '  %s --conditions=production %s runner connect <url> <code> --dir %s\n' \
      "$(shell_quote "$node_path")" "$(shell_quote "$cli")" "$(shell_quote "$root/runner")"
    exit 1
  fi
  printf 'Installation complete.\n'
  exit 0
fi

cp "$app/current/packages/launcher/bootloader.mjs" "$scratch/bootloader.mjs"
mv -f "$scratch/bootloader.mjs" "$bootloader"

cli=$app/current/packages/cli/dist/index.js
remaining=$scratch/remaining
: >"$remaining"
setup_workspace() {
  TSUGIMORI_BROWSER=$browser TSUGIMORI_SANDBOX=$sandbox_config \
    "$node_path" --conditions=production "$cli" setup "$ws" --guided --yes --remaining-file "$remaining"
}
if [ "$tty" = yes ] && [ "$yes" = no ] && [ "$no_onboard" = no ]; then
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
linger_state=skipped
unit_state=none
if [ "$no_service" = yes ]; then
  service_state='skipped (--no-service)'
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$unit_dir"
  unit_temp=$(mktemp "$unit_dir/.tsugimori.XXXXXXXX")
  exec_start="$(unit_quote "$node_path" exec) $(unit_quote "$bootloader" exec)"
  if [ "$branch" != main ]; then
    exec_start="$exec_start --branch $(unit_quote "$branch" exec)"
  fi
  unit_path=$(unit_quote "PATH=$PATH")
  cat >"$unit_temp" <<UNIT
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
  chmod 644 "$unit_temp"
  mv -f "$unit_temp" "$unit"
  unit_state=$unit
  unit_temp=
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
  service_user=${service_user:-$(id -un)}
  linger=$(loginctl show-user "$service_user" -p Linger 2>/dev/null || :)
  linger_state='already enabled'
  if [ "$linger" != Linger=yes ] && [ "$linger" != yes ]; then
    if [ "$(id -u)" = 0 ]; then
      set -- loginctl enable-linger "$service_user"
    elif [ "$tty" = yes ] && [ -z "$installed$subids_added" ]; then
      set -- sudo loginctl enable-linger "$service_user"
    else
      set -- sudo -n loginctl enable-linger "$service_user"
    fi
    if [ "$tty" = yes ]; then
      "$@" </dev/tty && linger_state=enabled || linger_state='not enabled'
    else
      "$@" </dev/null 2>/dev/null && linger_state=enabled || linger_state='not enabled'
    fi
    if [ "$linger_state" = 'not enabled' ]; then
      printf 'sudo loginctl enable-linger %s\n' "$(shell_quote "$service_user")" >>"$remaining"
    fi
  fi
else
  service_state='manual (systemd user manager unavailable)'
fi

case "$service_state" in
  skipped*|manual*) printf '%s\n' "$start_command" >>"$remaining" ;;
esac

# The gateway-host runner pairs over loopback through the workspace's control
# socket, so it needs no chat code. Without a working backend it prints each
# backend's error and fix; the gateway install still succeeds.
runner_state='skipped (--no-runner)'
if [ "$no_runner" = no ]; then
  # Setup that stopped midway is finished by runner connect: with runner.json
  # but no unit it resumes; without runner.json the gateway pairs the local
  # runner again under its ID unless that runner is connected.
  if [ -f "$HOME/tsugimori-runner/runner.json" ] && [ -f "$runner_unit" ]; then
    runner_state="kept ($HOME/tsugimori-runner)"
  elif [ "$service_state" != 'running (systemd user service)' ]; then
    runner_state='not set up: the gateway service is not running'
    printf '%s\n' 'After the gateway starts, add the runner with /setup add runner in chat' >>"$remaining"
  else
    # The runner's git identity, as for --runner above.
    connect_runner() {
      set -- runner connect --local "$ws" $tools_flag
      if [ -n "$runner_git_name" ]; then set -- "$@" --git-name "$runner_git_name"; fi
      if [ -n "$runner_git_email" ]; then set -- "$@" --git-email "$runner_git_email"; fi
      "$node_path" --conditions=production "$cli" "$@"
    }
    if [ "$tty" = yes ] && [ "$yes" = no ]; then
      connect_runner </dev/tty >/dev/tty 2>/dev/tty && runner_state='set up' || runner_state=failed
    else
      connect_runner </dev/null && runner_state='set up' || runner_state=failed
    fi
    if [ "$runner_state" = failed ]; then
      runner_state='not set up (see the error above)'
      printf '%s\n' 'Fix the runner error above, then add the runner with /setup add runner in chat' >>"$remaining"
    fi
  fi
fi

slot=$(cd "$app/current" && pwd -P)
sha=$(git -C "$slot" rev-parse HEAD)
printf 'Install summary\n'
printf '  System packages installed: %s\n' "${installed:-none}"
printf '  Sandbox backend: %s\n' "${sandbox:-none}"
printf '  Subordinate IDs added: %s\n' "${subids_added:-none}"
printf '  Private runtime: %s (%s)\n' "$node_path" "$("$node_path" --version)"
printf '  App: %s\n  Workspace: %s\n' "$app" "$ws"
printf '  Slot: %s\n  SHA: %s\n' "${slot##*/}" "$sha"
printf '  User unit: %s\n  Service: %s\n  Linger: %s\n' "$unit_state" "$service_state" "$linger_state"
printf '  Gateway-host runner: %s\n' "$runner_state"
if [ -s "$remaining" ]; then
  printf 'Remaining steps\n'
  sed 's/^/  /' "$remaining"
else
  printf 'Installation complete.\n'
fi
if [ "${setup_failed:-}" = yes ] || [ "$service_state" = 'failed (systemd user service)' ]; then
  exit 1
fi
