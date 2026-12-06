const en = {
  egressBlocked: (task: string, host: string, site: string) =>
    `Blocked browser secret egress. Task ${task}, destination host ${host}, secret site ${site}.`,
  handoff: 'I need you to take over the browser: ',
};

const zh: typeof en = {
  egressBlocked: (task, host, site) =>
    `已阻擋瀏覽器傳送機密資料。任務 ${task}，目的主機 ${host}，機密資料所屬網站 ${site}。`,
  handoff: '需要你接手瀏覽器：',
};

export const browserMessages = { en, 'zh-TW': zh };
