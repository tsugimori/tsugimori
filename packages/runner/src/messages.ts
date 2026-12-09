/**
 * Terminal texts of `tsugimori runner connect`, in the gateway's locales.
 * The locale comes from the gateway's `welcome`; before pairing, from `LANG`.
 */
const numbered = (steps: string[]) =>
  steps.map((step, index) => `${index + 1}. ${step}`).join(' ');

const messages = {
  en: {
    usage:
      'Usage: tsugimori runner connect [<gateway URL> <code>] [--dir <dir>] [--local <workspace>] [--tools none|gh|glab|gh,glab] [--git-name <name>] [--git-email <email>]',
    steps: (local: boolean) =>
      `Steps: ${numbered(['check isolation backends', 'git identity', 'gh and glab', 'exchange the pairing code', 'SSH key', ...(local ? ['gateway-host mounts'] : []), 'image and container', 'Claude login check', 'service'])}. Press Ctrl+C to cancel.`,
    probing: 'Checking isolation backends…',
    localPairing: (id: string) =>
      `Pairing runner ${id} with the gateway on this host.`,
    localPairingFailed: (detail: string) =>
      `The runner could not pair with the gateway on this host: ${detail}`,
    backendChosen: (backend: string) => `Using ${backend}.`,
    backendFailed: (errors: string) => `No isolation backend works:\n${errors}`,
    backendError: (backend: string, error: string, fix: string) =>
      `- ${backend}: ${error}\n  Fix: ${fix}`,
    fix: {
      podman:
        'Install podman and set up subordinate IDs for this user (see plugins/exec-podman README), or list another backend in runner.isolation.',
      docker:
        'Install Docker and allow this user to run it, or list another backend in runner.isolation.',
      host: 'Install git and Claude Code CLI.',
    },
    pairing: 'Exchanging the pairing code…',
    codeRefused:
      'The pairing code is invalid or has expired. Get a new one with `/setup add runner`, then run this command again with it.',
    pairFailed: (status: number, detail: string) =>
      `The gateway refused the pairing code (HTTP ${status}${detail ? `: ${detail}` : ''}). Ask the owner for a new code with /setup add runner.`,
    paired: (id: string) => `Paired as runner ${id}.`,
    sshKey: (key: string) =>
      `Add this SSH key to the repository as a deploy key with write access:\n${key}`,
    gitName: (current: string) =>
      `Git author name${current ? ` [${current}]` : ''}: `,
    gitEmail: (current: string) =>
      `Git author email${current ? ` [${current}]` : ''}: `,
    gitMissing: 'A git author name and email are required.',
    tools:
      'Install the GitHub CLI (gh) and GitLab CLI (glab) in the runner image? Leads use them to open pull or merge requests. [none/gh/glab/gh,glab, default none]: ',
    toolsInvalid: (answer: string) =>
      `${answer} is not a tool choice. Answer none, gh, glab or gh,glab.`,
    toolsChosen: (tools: string) => `Tools in the runner image: ${tools}.`,
    toolsLater: (config: string) =>
      `No gh or glab is installed. To add them later, set "tools": ["gh", "glab"] (or one of them) in ${config} and restart the runner with: systemctl --user restart tsugimori-runner`,
    claudeHome: (options: string) =>
      `Several Claude homes are configured. Which one should jobs share? ${options}: `,
    image: 'Building the runner image (the first run can take minutes)…',
    service: 'Installed and started tsugimori-runner.service.',
    resuming:
      'This runner is paired but its setup did not finish. Finishing the image and the service.',
    linger:
      'To keep the runner running after you log out, run: sudo loginctl enable-linger $USER',
    foreground: 'No systemd user manager found; running in the foreground.',
    connecting: (url: string) => `Connecting to ${url}…`,
    connected: 'Connected.',
    reconnecting: (seconds: number, reason: string) =>
      `Connection lost (${reason}); retrying in ${seconds} s.`,
    revoked: (cleanup: string) =>
      `This runner was removed on the gateway. Clean up with:\n${cleanup}`,
    updating: (sha: string) => `Updating to ${sha}…`,
    cancelled: 'Cancelled; no token was kept.',
  },
  'zh-TW': {
    usage:
      '用法：tsugimori runner connect [<閘道 URL> <配對碼>] [--dir <目錄>] [--local <工作區>] [--tools none|gh|glab|gh,glab] [--git-name <名稱>] [--git-email <email>]',
    steps: (local: boolean) =>
      `步驟：${numbered(['檢查隔離環境', 'git 身分', 'gh 與 glab', '交換配對碼', 'SSH 金鑰', ...(local ? ['閘道主機掛載'] : []), '映像與容器', '檢查 Claude 登入', '服務'])}。按 Ctrl+C 可取消。`,
    probing: '正在檢查隔離環境…',
    localPairing: (id: string) => `正在與這台主機上的閘道配對執行器 ${id}。`,
    localPairingFailed: (detail: string) =>
      `執行器無法與這台主機上的閘道配對：${detail}`,
    backendChosen: (backend: string) => `使用 ${backend}。`,
    backendFailed: (errors: string) => `沒有可用的隔離環境：\n${errors}`,
    backendError: (backend: string, error: string, fix: string) =>
      `- ${backend}：${error}\n  修正：${fix}`,
    fix: {
      podman:
        '請安裝 podman 並為此使用者設定 subordinate IDs（見 plugins/exec-podman README），或在 runner.isolation 列出其他隔離環境。',
      docker:
        '請安裝 Docker 並允許此使用者執行，或在 runner.isolation 列出其他隔離環境。',
      host: '請安裝 git 與 Claude Code CLI。',
    },
    pairing: '正在交換配對碼…',
    codeRefused:
      '配對碼無效或已失效。請用 `/setup add runner` 取得新的配對碼，再用它重新執行這個指令。',
    pairFailed: (status: number, detail: string) =>
      `閘道拒絕了配對碼（HTTP ${status}${detail ? `：${detail}` : ''}）。請擁有者用 /setup add runner 產生新的配對碼。`,
    paired: (id: string) => `已配對為執行器 ${id}。`,
    sshKey: (key: string) =>
      `請把這把 SSH 金鑰加到儲存庫，設為有寫入權限的 deploy key：\n${key}`,
    gitName: (current: string) =>
      `Git 作者名稱${current ? ` [${current}]` : ''}：`,
    gitEmail: (current: string) =>
      `Git 作者 email${current ? ` [${current}]` : ''}：`,
    gitMissing: '必須提供 git 作者名稱與 email。',
    tools:
      '要在執行器映像安裝 GitHub CLI（gh）與 GitLab CLI（glab）嗎？主導代理用它們開 pull request 或 merge request。[none/gh/glab/gh,glab，預設 none]：',
    toolsInvalid: (answer: string) =>
      `${answer} 不是有效的選擇，請回答 none、gh、glab 或 gh,glab。`,
    toolsChosen: (tools: string) => `執行器映像中的工具：${tools}。`,
    toolsLater: (config: string) =>
      `沒有安裝 gh 或 glab。之後要加入，請在 ${config} 設定 "tools": ["gh", "glab"]（或其中一個），再執行 systemctl --user restart tsugimori-runner 重新啟動執行器。`,
    claudeHome: (options: string) =>
      `設定了多個 Claude home，工作要共用哪一個？${options}：`,
    image: '正在建立執行器映像（第一次可能需要數分鐘）…',
    service: '已安裝並啟動 tsugimori-runner.service。',
    resuming: '這個 runner 已配對，但設定沒有做完。接著建立映像並安裝服務。',
    linger: '若要在登出後繼續執行，請執行：sudo loginctl enable-linger $USER',
    foreground: '找不到 systemd 使用者服務，改在前景執行。',
    connecting: (url: string) => `正在連線到 ${url}…`,
    connected: '已連線。',
    reconnecting: (seconds: number, reason: string) =>
      `連線中斷（${reason}），${seconds} 秒後重試。`,
    revoked: (cleanup: string) =>
      `此執行器已在閘道上移除。請執行以下指令清理：\n${cleanup}`,
    updating: (sha: string) => `正在更新到 ${sha}…`,
    cancelled: '已取消，未保留任何權杖。',
  },
};

export type RunnerLocale = keyof typeof messages;

export function localeFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const lang = env.LC_ALL ?? env.LC_MESSAGES ?? env.LANG ?? '';
  return /^zh[_-](TW|HK|Hant)/i.test(lang) ? 'zh-TW' : 'en';
}

export function runnerMessages(locale: RunnerLocale) {
  return messages[locale];
}
