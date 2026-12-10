import { AdminServer } from '../src/index.ts';
import { createFixtureDevelop } from './develop-fixtures.ts';
import { createFixtureReader } from './fixtures.ts';

const port = process.env.TSUGIMORI_PREVIEW_PORT ?? '8788';
const empty = process.argv.includes('--empty');
const { reader } = createFixtureReader(empty);
const server = new AdminServer(
  { reader, develop: createFixtureDevelop(empty) },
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
