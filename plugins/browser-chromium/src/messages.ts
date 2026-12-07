import type { BrowserPopupCloseReason } from './browser-popups.ts';

const en = {
  egressBlocked: (task: string, host: string, site: string) =>
    `Blocked browser secret egress. Task ${task}, destination host ${host}, secret site ${site}.`,
  handoff: 'I need you to take over the browser: ',
  popupClosed: (
    id: string,
    reason: BrowserPopupCloseReason,
    url: string,
    returnedTo?: string,
  ) =>
    `Popup ${id} closed (${popupReasons.en[reason]}): ${url}` +
    (returnedTo ? `. You are back on its opener page ${returnedTo}.` : ''),
  openPopups: 'Open popups',
};

const zh: typeof en = {
  egressBlocked: (task, host, site) =>
    `已阻擋瀏覽器傳送機密資料。任務 ${task}，目的主機 ${host}，機密資料所屬網站 ${site}。`,
  handoff: '需要你接手瀏覽器：',
  popupClosed: (id, reason, url, returnedTo) =>
    `彈出視窗 ${id} 已關閉（${popupReasons['zh-TW'][reason]}）：${url}` +
    (returnedTo ? `。已回到開啟它的頁面 ${returnedTo}。` : ''),
  openPopups: '開啟中的彈出視窗',
};

const popupReasons: Record<
  'en' | 'zh-TW',
  Record<BrowserPopupCloseReason, string>
> = {
  en: {
    agent: 'closed by you',
    guard_failed: 'its request checks could not be attached',
    idle: 'unused for 5 minutes',
    internal_page: 'it opened a browser-internal page',
    limit: 'more than 3 popups were open, so the oldest closed',
    not_opened_by_agent: 'the page opened it without your click',
    owner: 'closed by the owner',
    site: 'closed by the site',
    tab_closed: 'its tab closed',
  },
  'zh-TW': {
    agent: '由你關閉',
    guard_failed: '無法套用請求檢查',
    idle: '5 分鐘未使用',
    internal_page: '開啟了瀏覽器內部頁面',
    limit: '超過 3 個彈出視窗，已關閉最舊的一個',
    not_opened_by_agent: '頁面未經你點擊就自行開啟',
    owner: '由擁有者關閉',
    site: '由網站關閉',
    tab_closed: '所屬分頁已關閉',
  },
};

export const browserMessages = { en, 'zh-TW': zh };
