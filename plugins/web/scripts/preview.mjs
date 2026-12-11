import { AdminServer } from '../src/index.ts';
import { createFixtureChatWrites } from './chat-write-fixtures.ts';
import { createFixtureDevelop } from './develop-fixtures.ts';
import { createFixtureReader } from './fixtures.ts';
import { createFixtureJobs } from './job-fixtures.ts';

const port = process.env.TSUGIMORI_PREVIEW_PORT ?? '8788';
const empty = process.argv.includes('--empty');
const { emit, reader, rooms } = createFixtureReader(empty);
const develop = createFixtureDevelop(empty);
const jobs = createFixtureJobs(empty, process.argv.includes('--one-runner'));
const server = new AdminServer(
  {
    reader,
    // `--fail` makes every chat page write fail the way the gateway reports it.
    chat: createFixtureChatWrites(rooms, process.argv.includes('--fail'), emit),
    develop: {
      ...develop,
      ...jobs,
      replyJob: (input) =>
        jobs.job(input.jobId, Date.now())
          ? jobs.replyJob(input)
          : develop.replyJob(input),
    },
  },
  {
    allowLocalWithoutAccess: true,
    listen: '127.0.0.1:' + port,
    localViewer: process.argv.includes('--viewer'),
  },
);
const address = await server.start();
console.log('Fixture console at http://127.0.0.1:' + address.port);
for (const event of ['SIGINT', 'SIGTERM'])
  process.once(event, () => void server.stop());
