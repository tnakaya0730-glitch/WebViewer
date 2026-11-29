import { processDecodePort } from './decode';

interface Endpoint {
  addEventListener(type: 'message', callback: (event: MessageEvent<MessagePort>) => void): void;
}

(globalThis as unknown as Endpoint).addEventListener('message', ({ data }) => processDecodePort(data));
