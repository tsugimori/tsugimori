import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const workspace = process.argv[3];
const fixture = join(workspace, '..');
const log = (event, fields = {}) => {
  appendFileSync(
    join(fixture, 'events'),
    JSON.stringify({ event, ...fields }) + '\n',
  );
};
const flag = (name) => existsSync(join(fixture, name));
if (process.argv[2] === 'update-runtimes') {
  log('update-runtimes', {
    slot: basename(process.cwd()),
    workspace,
    nodeOptions: process.env.NODE_OPTIONS,
  });
  if (flag('runtimes-error')) {
    console.error('browser-chromium: download failed');
    process.exit(1);
  }
  process.exit(0);
}
const send = (message) => {
  if (process.connected) process.send(message, () => {});
};
let hello;
let drains = 0;
let resumeFailures = flag('resume-fail')
  ? Number(readFileSync(join(fixture, 'resume-fail'), 'utf8'))
  : 0;
const proposals = new Map();
let approvalCount = 0;
const nextApprovalId = () =>
  ++approvalCount === 1 ? 'card' : `card-${approvalCount}`;
process.on('SIGTERM', () => {
  log('stop', { sha: hello?.sha });
  process.exit(0);
});
process.on('disconnect', () => process.exit(0));
process.on('message', ({ id, type, body, ok }) => {
  if (type === 'hello') return;
  if (ok !== undefined) {
    log('response', { id, body });
    return;
  }
  const reply = (body) => send({ id, ok: true, body });
  const fail = (error) => send({ id, ok: false, error });
  switch (type) {
    case 'propose': {
      log('propose', { body });
      const existing = proposals.get(body.to);
      if (existing && flag('deny')) reply({ status: 'skipped' });
      else if (flag('auto')) {
        if (existing?.status === 'approved') reply(existing);
        else {
          const approved = {
            id: nextApprovalId(),
            status: 'approved',
            automatic: true,
          };
          proposals.set(body.to, approved);
          log('auto_approved', { body });
          reply(approved);
        }
      } else if (existing) reply(existing);
      else {
        const pending = {
          id: nextApprovalId(),
          expiresAt: Date.now() + 30_000,
          status: 'pending',
        };
        proposals.set(body.to, pending);
        log('card', { body });
        reply(pending);
      }
      break;
    }
    case 'approval':
      log('approval');
      if (flag('deny')) reply({ status: 'ended' });
      else if (flag('approve'))
        reply({ status: 'approved', decidedAt: Date.now(), automatic: false });
      else reply({ status: 'pending' });
      break;
    case 'drain':
      log('drain');
      reply(
        flag('busy') && drains++ === 0
          ? { busy: true }
          : {
              database: join(
                workspace,
                'data',
                flag('backup-error') ? 'absent.db' : 'test.db',
              ),
            },
      );
      break;
    case 'status':
      log('status');
      reply({
        sha: hello.sha,
        schemaMatches: !flag('unhealthy'),
        agents: [],
        platforms: [],
      });
      break;
    case 'report':
      log('report', { body });
      reply();
      break;
    case 'watch':
      log('watch', { body });
      // With `hold-watch` the gateway never answers, so a test sees whether the launcher waits.
      if (!flag('hold-watch')) reply();
      break;
    case 'resume':
      log('resume');
      if (resumeFailures-- > 0) fail('gateway is still starting');
      else reply();
      break;
  }
});

process.on('message', (message) => {
  if (message.type !== 'hello') return;
  hello = message;
  log('hello', { body: hello });
  if (flag('damage')) {
    const db = new DatabaseSync(join(workspace, 'data', 'test.db'));
    db.exec("UPDATE sample SET value = 'new'");
    db.close();
  }
  if (flag('unhealthy')) {
    process.stderr.write('fake gateway warning\n');
    send({ type: 'stderr', text: 'fake gateway warning\n' });
  }
  const checkMinutes = flag('periodic') ? 5 : 60;
  if (!flag('skip-boot'))
    send({ id: 'boot', type: 'bootCheck', body: { checkMinutes } });
  else if (flag('periodic'))
    send({ id: 'periodic', type: 'scheduleChecks', body: { checkMinutes } });
  const check = join(fixture, 'request-check');
  setInterval(() => {
    if (!existsSync(check)) return;
    const requesterTask = readFileSync(check, 'utf8');
    unlinkSync(check);
    // An empty flag asks without a task, as a check after a merge does.
    send({
      id: 'check',
      type: 'check',
      body: requesterTask ? { requesterTask } : {},
    });
  }, 25).unref();
});
