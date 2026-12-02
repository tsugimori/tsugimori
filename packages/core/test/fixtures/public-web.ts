import { Socket } from 'node:net';

export function connectWebSocket({ host }: { host: string }) {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: host });
  process.nextTick(() => socket.emit('connect'));
  return socket;
}
