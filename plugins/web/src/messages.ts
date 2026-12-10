import type { AdminWorkspace } from '@tsugimori/plugin-sdk';

// Server-rendered text for requests the console's pages cannot answer.
const en = {
  forbidden: 'Access denied.',
  method: 'This method is not supported here.',
  notFound: 'The requested page was not found.',
  internal: 'An internal server error occurred.',
  unavailableTitle: 'Console unavailable',
  unavailable: 'The admin UI is not built.',
};

const zh: typeof en = {
  forbidden: '無法存取。',
  method: '這裡不支援這個請求方法。',
  notFound: '找不到指定的頁面。',
  internal: '伺服器發生錯誤。',
  unavailableTitle: '無法使用管理介面',
  unavailable: '管理介面尚未建置。',
};

export const webMessages: Record<AdminWorkspace['locale'], typeof en> = {
  en,
  'zh-TW': zh,
};
