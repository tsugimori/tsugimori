import type { AdminWorkspace } from '@tsugimori/plugin-sdk';

// Server-rendered text for requests the console's pages cannot answer.
const en = {
  forbidden: 'Access denied.',
  method: 'This method is not supported here.',
  notFound: 'The requested page was not found.',
  internal: 'An internal server error occurred.',
  unavailableTitle: 'Console unavailable',
  unavailable: 'The admin UI is not built.',
  invalidChat: 'The chat or message cursor is invalid.',
  chatNotFound: 'Chat not found.',
  history: 'Plain history',
  backToChat: 'Back to the chat',
  bot: 'Bot',
  deleted: '[Deleted message]',
  attachment: '[Attachment]',
  oldest: 'Beginning of the conversation',
  older: 'Load older messages',
  newest: '↓ Latest',
};

const zh: typeof en = {
  forbidden: '無法存取。',
  method: '這裡不支援這個請求方法。',
  notFound: '找不到指定的頁面。',
  internal: '伺服器發生錯誤。',
  unavailableTitle: '無法使用管理介面',
  unavailable: '管理介面尚未建置。',
  invalidChat: '聊天室或訊息游標無效。',
  chatNotFound: '找不到聊天室。',
  history: '純文字紀錄',
  backToChat: '回到聊天室',
  bot: '機器人',
  deleted: '［訊息已刪除］',
  attachment: '［附件］',
  oldest: '已到最早的訊息',
  older: '載入更早的訊息',
  newest: '↓ 最新',
};

export const webMessages: Record<AdminWorkspace['locale'], typeof en> = {
  en,
  'zh-TW': zh,
};
