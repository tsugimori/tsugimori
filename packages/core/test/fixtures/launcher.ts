import {
  type CheckResult,
  connectToGateway,
  connectToLauncher,
  type LauncherHello,
} from '@tsugimori/launcher/protocol';
import { EventEmitter } from 'node:events';

/** One end of an in-memory IPC channel. */
class Channel extends EventEmitter {
  connected = true;
  peer?: Channel;

  send(message: unknown, callback: (error: Error | null) => void) {
    queueMicrotask(() => {
      this.peer!.emit('message', message);
      callback(null);
    });
    return true;
  }
}

/**
 * A launcher that greets the gateway with `hello`, resumes it at boot, and
 * records each check the gateway asks for.
 */
export async function fakeLauncher(
  hello: LauncherHello,
  check: () => CheckResult = () => ({ status: 'checked', latest: hello.sha }),
) {
  const gatewayPort = new Channel();
  const launcherPort = new Channel();
  launcherPort.peer = gatewayPort;
  gatewayPort.peer = launcherPort;
  const connected = connectToLauncher(gatewayPort);
  const checks: { requesterTask?: string }[] = [];
  const ipc = connectToGateway(
    launcherPort,
    hello,
    {
      bootCheck: async () => {
        await ipc.request('resume', undefined);
        return {};
      },
      check: (body) => {
        checks.push(body);
        return check();
      },
      scheduleChecks: () => {},
    },
    () => {},
  );
  const connection = await connected;
  if (!connection) throw new Error('The fake launcher did not connect');
  return { checks, connection, ipc };
}
