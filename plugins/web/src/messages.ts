import type { AdminWorkspace } from '@tsugimori/plugin-sdk';

// Server-rendered text. Wording matches the console catalog in ui/app/lib/i18n.ts.
const en = {
  forbidden: 'Access denied.',
  method: 'Only GET is supported.',
  notFound: 'The requested page was not found.',
  invalidChat: 'The chat or message cursor is invalid.',
  chatNotFound: 'Chat not found.',
  internal: 'An internal server error occurred.',
  unavailableTitle: 'Console unavailable',
  unavailable: 'The admin UI is not built.',
  viewHistory: 'View chat history',
  deleted: '[Deleted message]',
  attachment: '[Attachment]',
  oldest: 'Beginning of the conversation',
  older: 'Load older messages',
  newest: '↓ Latest',
  messages: 'Messages',
};

const zh: typeof en = {
  forbidden: '無法存取。',
  method: '只支援 GET。',
  notFound: '找不到指定的頁面。',
  invalidChat: '聊天室或訊息游標無效。',
  chatNotFound: '找不到聊天室。',
  internal: '伺服器發生錯誤。',
  unavailableTitle: '無法使用管理介面',
  unavailable: '管理介面尚未建置。',
  viewHistory: '查看聊天紀錄',
  deleted: '［訊息已刪除］',
  attachment: '［附件］',
  oldest: '已到最早的訊息',
  older: '載入更早的訊息',
  newest: '↓ 最新',
  messages: '訊息',
};

export const webMessages: Record<AdminWorkspace['locale'], typeof en> = {
  en,
  'zh-TW': zh,
};
