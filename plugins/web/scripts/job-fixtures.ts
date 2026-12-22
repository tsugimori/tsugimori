import type {
  DevelopJob,
  DevelopJobFilter,
  DevelopJobList,
  DevelopJobPage,
  DevelopReader,
  DevelopRunner,
  DevelopWriter,
  JobStatus,
} from '@tsugimori/plugin-sdk';

/**
 * Fixtures of the job and runner pages (`/jobs`, `/jobs/:id`, `/runners`):
 * one job in every state, reachable by its ID, on four runners of which one
 * is offline and one runs on the host. `oneRunner` keeps only the first runner.
 */

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const gateway = '4f2a9d1c83e05b7a6f19d2e4c0b8a37f5e61d920';
const base = '4f2a9d1c8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39';

const tickets: Record<number, { project: string; title: string }> = {
  55: { title: '每日備份改用 restic', project: 'home-infra' },
  60: { title: '時間軸改用事件表儲存', project: 'mikobot' },
  61: { title: '審查意見自動分類並寫回 ticket', project: 'mikobot' },
};

const failedReport = [
  '### 摘要',
  '',
  '實作 `GET /tickets/:id/events`，用 cursor 分頁，一頁 50 筆（D6）。功能完成，但 3 個測試失敗：最後一頁的 cursor 邊界差一，以及 `kind` 篩選在舊資料上會 KeyError。',
  '',
  '### 改了什麼',
  '',
  '- `app/api/events.py`：新路由與 cursor 編碼（base64 的 `created_at|id`）',
  '- `app/services/timeline.py`：改從 events 表讀取',
  '- 新增 12 個測試，4 個舊測試改寫',
  '',
  '### 測試結果',
  '',
  '```',
  '$ pytest -q tests/events tests/timeline --maxfail=10 -p no:cacheprovider',
  '..........................................................F.F...........F.....................  [100%]',
  '=================================== FAILURES ===================================',
  '______________________ test_events_pagination_cursor_roundtrip ______________________',
  '    def test_events_pagination_cursor_roundtrip(client, ticket_with_events):',
  '        page1 = client.get(f"/tickets/{ticket_with_events.id}/events?limit=50").json()',
  '        page2 = client.get(f"/tickets/{ticket_with_events.id}/events?limit=50&cursor={page1[\'next_cursor\']}").json()',
  '>       assert len(page2["items"]) == 50',
  'E       AssertionError: expected 50 got 49',
  'FAILED tests/events/test_pagination.py::test_events_pagination_cursor_roundtrip - AssertionError: expected 50 got 49',
  'FAILED tests/events/test_pagination.py::test_events_pagination_empty_after_last',
  "FAILED tests/timeline/test_api.py::test_timeline_filters_by_kind - KeyError: 'kind'",
  '3 failed, 98 passed in 37.02s',
  '```',
  '',
  '### 建議下一步',
  '',
  '把 cursor 比較從 `>` 改成 `>=` 並排除同一筆 id；舊資料的 `kind` 用 `payload.get("kind", "legacy")`。CI 紀錄：https://git.example.tw/mikobot/mikobot/-/pipelines/48213/jobs/912774/artifacts/browse/reports/pytest-junit-events-api-9a6c3f2e.xml',
].join('\n');

const doneReport = [
  '### 摘要',
  '',
  '每日備份從 rsync 改用 restic：增量、去重、加密，保留 7 個日備份、4 個週備份、6 個月備份（D2）。所有測試通過，還原演練成功，已開 PR #224。',
  '',
  '### 改了什麼',
  '',
  '- `scripts/backup/restic-backup.sh`：新的備份腳本（`restic backup` 後接 `forget --prune`）',
  '- `scripts/backup/rsync-backup.sh`：移除舊的 rsync 腳本',
  '- `systemd/restic-backup.service`、`restic-backup.timer`：每天 03:00 執行，失敗會通知 Telegram',
  '- `docs/runbook/backup-restore.md`：改寫還原步驟',
  '- 新增還原演練腳本 `tests/backup/test_restore_drill.sh`',
  '',
  '### 測試結果',
  '',
  '```',
  '$ bats tests/backup',
  ' ✓ restic repo init is idempotent',
  ' ✓ backup excludes cache and node_modules',
  ' ✓ forget --prune keeps 7 daily, 4 weekly, 6 monthly',
  ' ✓ missing RESTIC_PASSWORD_FILE fails fast',
  ' ✓ timer is scheduled at 03:00 Asia/Taipei',
  ' ✓ failure hook sends telegram notice',
  '6 tests, 0 failures',
  '```',
  '',
  '### 建議下一步',
  '',
  '第一次排程會在 12/10 03:00 跑。請到 home-infra 看一次 `restic snapshots` 有沒有新的快照，確認後把 #55 的「待驗證」改成已驗證。',
].join('\n');

type Seed = Partial<DevelopJobPage> & {
  id: string;
  label: string;
  status: JobStatus;
};

const sha = (short: string) => (short + '0'.repeat(40)).slice(0, 40);

export function createFixtureJobs(
  empty = false,
  oneRunner = false,
): Pick<DevelopReader, 'job' | 'jobs' | 'runnerJobs' | 'runners'> &
  Pick<DevelopWriter, 'replyJob'> {
  const now = Date.now();
  const at = (ago: number) => now - ago;
  const state = (
    ago: number,
    to: JobStatus,
    code?: string,
    detail?: string,
  ) => ({
    at: at(ago),
    to,
    reason: code ? { code, detail: detail ?? null } : null,
  });
  const progress = (list: [number, string][]) =>
    list.map(([ago, text]) => ({ at: at(ago), text }));

  const seeds: Seed[] = [
    {
      id: 'b81e5c07-2a4d-4c1e-9f3b-6d0e8a7c5b21',
      label: 'legacy-cleanup',
      status: 'waiting_input',
      ticketId: 60,
      runnerId: 'runner-tpe-02',
      startedAt: at(19 * minute),
      ranAt: at(18 * minute),
      activeMs: 4 * minute,
      branch:
        'lead/60-legacy-cleanup-drop-tickets-events-json-column-after-dual-write-window',
      baseSha: base,
      headSha: '6c0e8b3a91d47f20e5b8c3d6a1f09e7b2c4d5a68',
      deliveryMode: 'pr',
      question: {
        text: '舊的 `tickets.events` JSON 欄位要保留多久再刪？\n\n搬遷腳本（7c2e41ab）把資料寫進 events 表之後，舊欄位還在。如果現在就刪，回滾到 v2026.12.08 會讀不到時間軸；如果保留，每次寫事件都要雙寫，多一次 UPDATE（約 +3ms）。',
        options: [
          '保留 14 天，期間雙寫',
          '保留 7 天',
          '搬完立刻刪',
          '不刪，只停止寫入',
        ],
        proposal: '保留 14 天，期間雙寫',
        askedAt: at(9 * minute),
        link: 'https://t.me/c/1234567890/977',
        platformName: 'Telegram',
      },
      exchanges: [
        {
          askedAt: at(16 * minute),
          text: 'migration 檔名要接著 0031 編號，還是改用時間戳？',
          options: [],
          proposal: '改用時間戳',
          answer: {
            at: at(15 * minute),
            text: '接著編號，用 0032',
            by: 'owner',
            proposal: 'changed',
          },
        },
        {
          askedAt: at(12 * minute),
          text: '要不要順便刪掉 tickets.events_count 快取欄位？',
          options: [],
          proposal: '一起刪',
          answer: {
            at: at(12 * minute),
            text: '一起刪',
            by: 'owner',
            proposal: 'accepted',
          },
        },
        {
          askedAt: at(9 * minute),
          text: '舊的 `tickets.events` JSON 欄位要保留多久再刪？',
          options: [],
          proposal: '保留 14 天，期間雙寫',
          answer: null,
        },
      ],
      progress: progress([
        [18 * minute, '讀 ticket #60、決策 D7–D9，列出 4 項計畫'],
        [16 * minute, '問 migration 編號，1 分鐘後拿到回答'],
        [13 * minute, '刪除 events_count 快取欄位，改寫 3 個測試'],
        [10 * minute, '新增 0032_drop_events_json.sql 與 rollback 腳本'],
        [9 * minute, '提問：舊的 tickets.events 欄位要保留多久'],
      ]),
      states: [
        state(19 * minute, 'queued', 'runner_busy', '2/2'),
        state(18 * minute, 'running'),
        state(16 * minute, 'waiting_input'),
        state(15 * minute, 'running'),
        state(9 * minute, 'waiting_input'),
      ],
    },
    {
      id: '9a6c3f2e-71d0-4b8a-a3c5-0e9f2d6b4a18',
      label: 'events-api',
      status: 'failed',
      ticketId: 60,
      runnerId: 'runner-tpe-01',
      startedAt: at(86 * minute),
      ranAt: at(85 * minute),
      endedAt: at(64 * minute),
      activeMs: 19 * minute,
      branch: 'lead/60-events-api',
      baseSha: sha('1e4b7c2d9a0f3e6b5c8d7a4f1e2b3c6d9a0e5f47'),
      headSha: '9c1e4ab2f7d03e5a8b6c1d9f0e2a4b7c3d5e8f10',
      deliveryMode: 'pr',
      error: 'pytest 3 個失敗',
      report: failedReport,
      progress: progress([
        [83 * minute, '讀需求 v2，決定用 cursor 分頁（D6）'],
        [78 * minute, '實作 GET /tickets/:id/events'],
        [67 * minute, 'cursor 編碼完成，開始跑測試'],
        [64 * minute, '3 個測試失敗，停止並寫報告'],
      ]),
      files: [
        { path: 'app/api/events.py', insertions: 142, deletions: 0 },
        { path: 'app/services/timeline.py', insertions: 38, deletions: 61 },
        {
          path: 'tests/events/test_pagination.py',
          insertions: 96,
          deletions: 0,
        },
        { path: 'tests/timeline/test_api.py', insertions: 24, deletions: 18 },
      ],
      commits: [
        {
          sha: '9c1e4ab2f7d03e5a8b6c1d9f0e2a4b7c3d5e8f10',
          subject: 'events api with cursor pagination (tests failing)',
        },
        {
          sha: '3d82f0e6a1b4c7d9e2f5a8b0c3d6e9f1a4b7c0d2',
          subject: 'read timeline from events table',
        },
      ],
      states: [
        state(86 * minute, 'queued'),
        state(85 * minute, 'running'),
        state(64 * minute, 'failed'),
      ],
    },
    {
      id: '4e1d7a25-93c2-4f6e-b1a8-5d7c0e2f9b34',
      label: 'disk-usage-report',
      status: 'interrupted',
      ticketId: null,
      runnerId: 'runner-gcp-01',
      startedAt: at(51 * minute),
      ranAt: at(50 * minute),
      endedAt: at(31 * minute),
      activeMs: 9 * minute,
      branch: 'lead/disk-usage-report',
      baseSha: base,
      headSha: 'c5e2a17b3d90f4e6a1c8b2d7e0f5a9c3b6d4e182',
      deliveryMode: 'branch',
      stateReason: 'runner_offline',
      progress: progress([
        [49 * minute, '列出要統計的目錄與輸出格式'],
        [43 * minute, '統計腳本寫到一半'],
      ]),
      files: [
        { path: 'scripts/disk_usage_report.py', insertions: 31, deletions: 0 },
      ],
      commits: [
        {
          sha: 'c5e2a17b3d90f4e6a1c8b2d7e0f5a9c3b6d4e182',
          subject: 'wip: disk usage report script',
        },
      ],
      states: [
        state(52 * minute, 'queued'),
        state(51 * minute, 'running'),
        state(31 * minute, 'interrupted', 'runner_offline', 'runner-gcp-01'),
      ],
    },
    {
      id: '7c2e41ab-5f8d-4e3a-9c60-b2d7e1a4f893',
      label: 'events-table-migration',
      status: 'running',
      ticketId: 60,
      runnerId: 'runner-tpe-01',
      startedAt: at(39 * minute),
      ranAt: at(38 * minute),
      activeMs: 31 * minute,
      branch: 'lead/60-events-table-migration-with-ulid-backfill',
      baseSha: base,
      headSha: 'd41c7a0e93b25f6c18a4d7e0b2c9f3a6e5d1b874',
      deliveryMode: 'pr',
      progress: progress([
        [36 * minute, '讀需求 v3 與 D7–D9，列出 6 項計畫'],
        [23 * minute, '建立 events 表 migration，22 個單元測試通過'],
        [2 * minute, '搬遷腳本完成，跑整合測試中'],
      ]),
      states: [
        state(39 * minute, 'queued', 'runner_busy', '2/2'),
        state(38 * minute, 'running'),
      ],
    },
    {
      id: 'e04a7d19-6b2c-4a8f-8d1e-3f5c9b0a7e62',
      label: 'review-classifier',
      status: 'running',
      ticketId: 61,
      runnerId: 'runner-tpe-01',
      startedAt: at(72 * minute),
      ranAt: at(72 * minute),
      activeMs: 58 * minute,
      branch: 'lead/61-review-classifier',
      baseSha: base,
      headSha: null,
      deliveryMode: 'pr',
      progress: progress([
        [60 * minute, '第 1 輪：讀 ticket #61 與審查紀錄格式'],
        [45 * minute, '第 2 輪：先寫分類規則的測試'],
        [31 * minute, '第 3 輪：分類規則改成讀 YAML'],
        [6 * minute, '第 4 輪：補上 R 類別分類規則的測試'],
      ]),
      states: [state(72 * minute, 'queued'), state(72 * minute, 'running')],
    },
    {
      id: '3f9d0b62-8e1a-4c7d-a5b3-9e2f6c0d1a47',
      label: 'timeline-api',
      status: 'waiting_quota',
      ticketId: 60,
      runnerId: 'runner-tpe-02',
      startedAt: at(53 * minute),
      ranAt: at(52 * minute),
      activeMs: 24 * minute,
      branch: 'lead/60-timeline-api',
      baseSha: base,
      headSha: '8b3f1c6a2d9e07f45b1c8a3d6e0f2b9c7a4d5e13',
      deliveryMode: 'pr',
      stateReason: 'quota',
      quotaResetAt: at(-58 * minute),
      progress: progress([
        [41 * minute, '定義 API 介面與回應格式'],
        [18 * minute, '分頁 cursor 實作到一半'],
        [18 * minute, '收到額度用完的回報，開始等額度'],
      ]),
      states: [
        state(53 * minute, 'queued'),
        state(52 * minute, 'running'),
        state(18 * minute, 'waiting_quota', 'quota', String(at(-58 * minute))),
      ],
    },
    {
      id: '2b7e9c14-0d3f-4b6a-9e85-c1a7f2d0b396',
      label: 'deps-audit',
      status: 'queued',
      ticketId: null,
      runnerId: 'runner-tpe-01',
      startedAt: at(4 * minute),
      activeMs: 0,
      branch: 'lead/deps-audit-2026-12-10',
      baseSha: base,
      headSha: null,
      deliveryMode: 'pr',
      stateReason: 'runner_busy',
      slots: { used: 2, max: 2 },
      states: [state(4 * minute, 'queued', 'runner_busy', '2/2')],
    },
    {
      id: '5d0b8e41-c27a-4f19-b3e6-0a8d5c2f7e14',
      label: 'runner-self-check',
      status: 'done',
      ticketId: null,
      runnerId: 'runner-tpe-01',
      startedAt: at(9 * hour + 3 * minute),
      ranAt: at(9 * hour + 2 * minute),
      endedAt: at(8 * hour + 59 * minute),
      activeMs: 2 * minute,
      branch: null,
      baseSha: base,
      headSha: '8e1f0a3c5d7b9e2f4a6c8e0b2d4f6a8c0e2b4d6f',
      deliveryMode: 'direct',
      delivery: {
        mode: 'direct',
        ref: 'main',
        sha: '8e1f0a3c5d7b9e2f4a6c8e0b2d4f6a8c0e2b4d6f',
        url: null,
        compareUrl: null,
        error: null,
      },
      report: '### 摘要\n\npodman、gh、磁碟空間都正常，已更新 runner 狀態檔。',
      progress: progress([
        [9 * hour + 1 * minute, '檢查 podman、gh、磁碟空間'],
        [8 * hour + 59 * minute, '全部正常，更新 runner 狀態檔'],
      ]),
      states: [
        state(9 * hour + 3 * minute, 'queued'),
        state(9 * hour + 2 * minute, 'running'),
        state(8 * hour + 59 * minute, 'done'),
      ],
    },
    {
      id: '6e3b2d98-a4f1-4d7c-8b0e-2c9f5a1d3e76',
      label: 'restic-backup',
      status: 'done',
      ticketId: 55,
      runnerId: 'runner-gcp-01',
      startedAt: at(day + 12 * hour + 32 * minute),
      ranAt: at(day + 12 * hour + 31 * minute),
      endedAt: at(day + 12 * hour + 7 * minute),
      activeMs: 20 * minute,
      branch: 'lead/55-restic-backup',
      baseSha: sha('7d3a0e9b5c2f41a8e6d3b0c9f7a2e4d1b8c5a063'),
      headSha: 'e81b0d4f6a3c92e7b5d1a0c8f4e2b9d7a3c6e5f1',
      deliveryMode: 'pr',
      delivery: {
        mode: 'pr',
        ref: 'lead/55-restic-backup',
        sha: 'e81b0d4f6a3c92e7b5d1a0c8f4e2b9d7a3c6e5f1',
        url: 'https://github.com/example/home-infra/pull/224',
        compareUrl: null,
        error: null,
      },
      pr: {
        url: 'https://github.com/example/home-infra/pull/224',
        number: 224,
        compareUrl: null,
      },
      report: doneReport,
      progress: progress([
        [day + 12 * hour + 30 * minute, '讀 ticket #55，列出 4 項計畫'],
        [day + 12 * hour + 22 * minute, '改用 restic 並設定保留策略'],
        [day + 12 * hour + 7 * minute, '測試還原成功，開 PR'],
      ]),
      files: [
        {
          path: 'scripts/backup/restic-backup.sh',
          insertions: 74,
          deletions: 0,
        },
        {
          path: 'scripts/backup/rsync-backup.sh',
          insertions: 0,
          deletions: 58,
        },
        { path: 'systemd/restic-backup.service', insertions: 14, deletions: 0 },
        { path: 'systemd/restic-backup.timer', insertions: 9, deletions: 0 },
        {
          path: 'docs/runbook/backup-restore.md',
          insertions: 46,
          deletions: 12,
        },
        {
          path: 'tests/backup/test_restore_drill.sh',
          insertions: 38,
          deletions: 0,
        },
      ],
      commits: [
        {
          sha: 'e81b0d4f6a3c92e7b5d1a0c8f4e2b9d7a3c6e5f1',
          subject: 'restore drill script and runbook',
        },
        {
          sha: '1a6c9f3e8d2b07c5a4f1e9d3b6c0a8e2f5d7b4c1',
          subject: 'switch daily backup from rsync to restic',
        },
      ],
      states: [
        state(day + 12 * hour + 32 * minute, 'queued'),
        state(day + 12 * hour + 31 * minute, 'running'),
        state(day + 12 * hour + 7 * minute, 'done'),
      ],
    },
    {
      id: 'c27f1a90-3e6d-4a2b-9f17-8d4c0b5e2a63',
      label: 'deps-bump',
      status: 'cancelled',
      ticketId: null,
      runnerId: 'runner-tpe-02',
      startedAt: at(day + 3 * hour + 43 * minute),
      ranAt: at(day + 3 * hour + 43 * minute),
      endedAt: at(day + 3 * hour + 42 * minute),
      activeMs: 0,
      branch: 'lead/deps-bump-2026-12',
      baseSha: base,
      headSha: null,
      deliveryMode: 'pr',
      stateReason: 'user',
      progress: progress([[day + 3 * hour + 42 * minute, '取消（user）']]),
      states: [
        state(day + 3 * hour + 43 * minute, 'queued'),
        state(day + 3 * hour + 43 * minute, 'running'),
        state(day + 3 * hour + 42 * minute, 'cancelled', 'user'),
      ],
    },
    {
      id: 'b9f30c48-1d7e-4b5a-a2c9-6f0e3d8b1c75',
      label: 'nightly-e2e-flaky-hunt',
      status: 'timed_out',
      ticketId: null,
      runnerId: 'runner-tpe-01',
      startedAt: at(23 * hour + 23 * minute),
      ranAt: at(23 * hour + 22 * minute),
      endedAt: at(17 * hour + 21 * minute),
      activeMs: 6 * hour,
      branch: 'lead/nightly-e2e-flaky-hunt',
      baseSha: sha('7d3a0e9b5c2f41a8e6d3b0c9f7a2e4d1b8c5a063'),
      headSha: 'f2a8c61d4e07b39a5c1f8e2d6b0a4c7e3f9d5b28',
      deliveryMode: 'branch',
      stateReason: 'timeout',
      progress: progress([
        [23 * hour + 20 * minute, 'e2e 全套跑 20 次，記下不穩定的測試'],
        [21 * hour + 32 * minute, '找到 2 個不穩定的測試，開始逐一重現'],
        [18 * hour + 52 * minute, '重現 test_upload_resume，還在找原因'],
      ]),
      files: [
        {
          path: 'tests/e2e/test_upload_resume.py',
          insertions: 12,
          deletions: 4,
        },
      ],
      commits: [
        {
          sha: 'f2a8c61d4e07b39a5c1f8e2d6b0a4c7e3f9d5b28',
          subject: 'e2e: log retries for upload resume',
        },
      ],
      states: [
        state(23 * hour + 23 * minute, 'queued'),
        state(23 * hour + 22 * minute, 'running'),
        state(17 * hour + 21 * minute, 'timed_out', 'timeout'),
      ],
    },
  ];

  // Older ended jobs fill each runner's "recently ended" list.
  const older: [
    string,
    string,
    string,
    JobStatus,
    number,
    number | null,
    string?,
  ][] = [
    ['a1c08e5f', 'heartbeat-timeout', 'runner-tpe-01', 'done', 16 * hour, 58],
    ['71be4c2a', 'log-rotation', 'runner-tpe-01', 'done', day + 17 * hour, 57],
    [
      'e9c5b134',
      'runner-self-check',
      'runner-tpe-01',
      'done',
      2 * day + 9 * hour,
      null,
    ],
    [
      '0d9c4f71',
      'status-command',
      'runner-tpe-01',
      'done',
      2 * day + 21 * hour,
      54,
    ],
    ['2f6a8d07', 'ci-cache', 'runner-tpe-01', 'done', 3 * day, 49],
    [
      '4c7e0b95',
      'tg-retry-backoff',
      'runner-tpe-01',
      'failed',
      3 * day + 3 * hour,
      50,
      'gh 權限不足，無法開 PR',
    ],
    [
      '8f2d6a13',
      'ticket-search-index',
      'runner-tpe-01',
      'done',
      3 * day + 16 * hour,
      52,
    ],
    [
      '5a0e7d32',
      'timeline-ui-skeleton',
      'runner-tpe-02',
      'done',
      day + 4 * hour,
      60,
    ],
    [
      'b4d81c66',
      'runner-self-check',
      'runner-tpe-02',
      'done',
      day + 9 * hour,
      null,
    ],
    [
      '6c19f0e8',
      'tg-markdown-escape',
      'runner-tpe-02',
      'done',
      day + 20 * hour,
      56,
    ],
    [
      '39e6c0b1',
      'ticket-template-v2',
      'runner-tpe-02',
      'done',
      2 * day + 22 * hour,
      53,
    ],
    [
      '1f8a6c50',
      'runner-self-check',
      'runner-gcp-01',
      'done',
      day + 9 * hour,
      null,
    ],
    [
      'e2d7b041',
      'backup-verify',
      'runner-gcp-01',
      'failed',
      2 * day + 12 * hour,
      55,
      '還原測試逾時',
    ],
  ];
  older.forEach(
    ([short, label, runnerId, status, ago, ticketId, error], index) =>
      seeds.push({
        id: `${short}-0000-4000-8000-${String(index).padStart(12, '0')}`,
        label,
        status,
        ticketId,
        runnerId,
        startedAt: at(ago + 20 * minute),
        ranAt: at(ago + 19 * minute),
        endedAt: at(ago),
        activeMs: 17 * minute,
        error: error ?? null,
        deliveryMode: ticketId === null ? 'direct' : 'pr',
        delivery:
          status === 'done'
            ? ticketId === null
              ? {
                  mode: 'direct',
                  ref: 'main',
                  sha: sha(short),
                  url: null,
                  compareUrl: null,
                  error: null,
                }
              : {
                  mode: 'pr',
                  ref: `lead/${ticketId}-${label}`,
                  sha: sha(short),
                  url: `https://github.com/example/mikobot/pull/${170 + index}`,
                  compareUrl: null,
                  error: null,
                }
            : null,
        report: status === 'done' ? '### 摘要\n\n完成。' : null,
      }),
  );

  const jobs: DevelopJobPage[] = empty
    ? []
    : seeds.map((seed) => {
        const ticket = seed.ticketId ? tickets[seed.ticketId] : undefined;
        const list = seed.progress ?? [];
        return {
          ticketId: null,
          ticketTitle: ticket?.title ?? null,
          runnerId: null,
          startedAt: now,
          endedAt: null,
          activeMs: 0,
          branch: null,
          headSha: null,
          baseSha: null,
          stateReason: null,
          error: null,
          question: null,
          delivery: null,
          deliveryMode: null,
          quotaResetAt: null,
          ranAt: null,
          slots: null,
          timeoutMs: 6 * hour,
          report: null,
          exchanges: [],
          files: [],
          commits: [],
          pr: null,
          siblings: [],
          states: [],
          ...seed,
          lastProgress: list.at(-1) ?? null,
          progress: list,
        };
      });
  if (oneRunner)
    for (const job of jobs)
      if (job.status !== 'interrupted') job.runnerId = 'runner-tpe-01';
  for (const job of jobs)
    job.siblings =
      job.ticketId === null
        ? []
        : jobs
            .filter((other) => other.ticketId === job.ticketId && other !== job)
            .sort((a, b) => b.startedAt - a.startedAt)
            .map(({ id, label, status }) => ({ id, label, status }));

  const runners: DevelopRunner[] = empty
    ? []
    : ([
        {
          id: 'runner-tpe-01',
          connected: true,
          used: oneRunner ? 4 : 2,
          max: oneRunner ? 4 : 2,
          offlineSince: null,
          revision: gateway,
          loginExpiresAt: now + 12 * day,
          backend: 'podman',
          // Waits for its running jobs to end before it switches the CLI.
          claude: {
            login: 'ok',
            account: 'owner@example.com',
            cliVersion: '2.1.354',
            cliTarget: '2.1.360',
            cliError: null,
          },
          tools: [
            { name: 'gh', loggedIn: true },
            { name: 'glab', loggedIn: false },
          ],
          waitingQuota: oneRunner ? 1 : 0,
        },
        {
          id: 'runner-tpe-02.lab.home.arpa',
          connected: true,
          used: 2,
          max: 2,
          offlineSince: null,
          revision: '1c7b3e8a04f6d29b5e17c3a80d4f62b9e1c57a03',
          loginExpiresAt: now + 3 * day,
          backend: 'podman',
          // Its image build for the gateway's CLI version failed.
          claude: {
            login: 'ok',
            account: null,
            cliVersion: '2.1.354',
            cliTarget: '2.1.360',
            cliError:
              'Image build failed: npm error code ETARGET: No matching version found for @anthropic-ai/claude-code@2.1.360.',
          },
          tools: [
            { name: 'gh', loggedIn: true },
            { name: 'glab', loggedIn: false },
          ],
          waitingQuota: 1,
        },
        {
          id: 'runner-gcp-01',
          connected: false,
          used: null,
          max: 1,
          offlineSince: at(41 * minute),
          revision: 'b71c0e2f9a3d58c4e60b17a2d93f4c85e0a6b1d7',
          loginExpiresAt: now + 20 * day,
          backend: null,
          claude: null,
          tools: null,
          waitingQuota: 0,
        },
        {
          // A host runner keeps the host's claude, so it follows no version.
          id: 'runner-mac-01',
          connected: true,
          used: 0,
          max: 1,
          offlineSince: null,
          revision: gateway,
          loginExpiresAt: null,
          backend: 'host',
          claude: {
            login: 'shared',
            account: null,
            cliVersion: '2.1.340',
            cliTarget: null,
            cliError: null,
          },
          tools: [{ name: 'gh', loggedIn: true }],
          waitingQuota: 0,
        },
      ].slice(0, oneRunner ? 1 : 4) as DevelopRunner[]);
  // The second runner's jobs use its full host name.
  for (const job of jobs)
    if (job.runnerId === 'runner-tpe-02')
      job.runnerId = 'runner-tpe-02.lab.home.arpa';

  const active = new Set([
    'queued',
    'running',
    'waiting_input',
    'waiting_quota',
  ]);
  const failures = new Set(['failed', 'timed_out', 'interrupted']);
  const ranges = { '1d': day, '7d': 7 * day, '30d': 30 * day, all: Infinity };
  const view = (job: DevelopJobPage): DevelopJob => {
    const copy: Partial<DevelopJobPage> = { ...job };
    for (const key of [
      'progress',
      'report',
      'baseSha',
      'exchanges',
      'files',
      'commits',
      'pr',
      'siblings',
      'states',
    ] as const)
      delete copy[key];
    return copy as DevelopJob;
  };
  const rank = (job: DevelopJobPage) =>
    job.status === 'waiting_input'
      ? 0
      : failures.has(job.status) && now - (job.endedAt ?? 0) < day
        ? 1
        : active.has(job.status)
          ? 2
          : 3;
  const project = (job: DevelopJobPage) =>
    job.ticketId === null ? null : (tickets[job.ticketId]?.project ?? null);
  const matches = (filter: DevelopJobFilter) => (job: DevelopJobPage) =>
    (filter.status === undefined ||
      (filter.status === 'failures'
        ? failures.has(job.status)
        : job.status === filter.status)) &&
    (filter.runner === undefined || job.runnerId === filter.runner) &&
    (filter.ticket === undefined ||
      (filter.ticket === 'none'
        ? job.ticketId === null
        : job.ticketId === filter.ticket)) &&
    (filter.project === undefined || project(job) === filter.project) &&
    (filter.q === undefined ||
      job.label.toLowerCase().includes(filter.q.toLowerCase()));

  return {
    /** Resumes a waiting job with the answer, as the gateway would. */
    async replyJob({ jobId, text }) {
      const job = jobs.find(({ id }) => id === jobId);
      if (!job) return { ok: false, error: 'notFound' };
      if (job.status !== 'waiting_input' || !job.question)
        return { ok: false, error: 'notWaiting' };
      const open = job.exchanges.findLast(({ answer }) => !answer);
      if (open)
        open.answer = {
          at: Date.now(),
          text,
          by: 'owner',
          proposal:
            open.proposal === null
              ? null
              : open.proposal === text
                ? 'accepted'
                : 'changed',
        };
      job.question = null;
      job.status = 'running';
      job.states.push({ at: Date.now(), to: 'running', reason: null });
      return { ok: true };
    },
    runners: () => runners,
    job: (id) => jobs.find((job) => job.id === id),
    jobs(filter): DevelopJobList {
      const inRange = jobs.filter(
        (job) =>
          active.has(job.status) || now - job.startedAt < ranges[filter.range],
      );
      const count = (status: string) =>
        jobs.filter((job) => job.status === status).length;
      const ticketIds = [
        ...new Set(
          inRange.flatMap(({ ticketId }) => (ticketId ? [ticketId] : [])),
        ),
      ].sort((a, b) => b - a);
      return {
        jobs: inRange
          .filter(matches(filter))
          .sort((a, b) => rank(a) - rank(b) || b.startedAt - a.startedAt)
          .map((job) => ({
            ...view(job),
            project: project(job),
            recentProgress: job.progress.slice(-3),
          })),
        total: inRange.length,
        summary: {
          running: count('running'),
          waitingInput: count('waiting_input'),
          queued: count('queued'),
          waitingQuota: count('waiting_quota'),
          failed: jobs.filter(
            (job) => failures.has(job.status) && now - (job.endedAt ?? 0) < day,
          ).length,
        },
        options: {
          runners: runners.map(({ id }) => id),
          projects: [
            ...new Set(inRange.flatMap((job) => project(job) ?? [])),
          ].sort(),
          tickets: ticketIds.map((id) => ({
            id,
            title: tickets[id]?.title ?? '',
            count: inRange.filter(({ ticketId }) => ticketId === id).length,
          })),
          unticketed: inRange.filter(({ ticketId }) => ticketId === null)
            .length,
        },
      };
    },
    runnerJobs: () => ({
      revision: gateway,
      runners: runners.map(({ id }) => {
        const own = jobs.filter(({ runnerId }) => runnerId === id);
        return {
          runnerId: id,
          live: own
            .filter(({ status }) => active.has(status))
            .sort((a, b) => a.startedAt - b.startedAt)
            .map(view),
          recent: own
            .filter(({ status }) => !active.has(status))
            .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
            .slice(0, 10)
            .map(view),
        };
      }),
    }),
  };
}
