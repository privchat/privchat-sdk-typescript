import { afterEach, expect, it, vi } from 'vitest';
import type { WebSocketLike } from '@msgtrans/client';
import { PrivchatClient } from '../../src/index.js';
import { generateLocalMessageId } from '../../src/defaults.js';

const gatewayUrls = ['wss://one/gate', 'wss://two/gate'];
function socket(): WebSocketLike {
  return {
    readyState: 1, binaryType: '', send: vi.fn(), close: vi.fn(),
    onopen: null, onmessage: null, onclose: null, onerror: null,
  };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('times out a silent Gate and rotates the next dial after success', async () => {
  vi.useFakeTimers();
  const urls: string[] = [];
  const stalled = socket();
  const client = new PrivchatClient({
    gatewayUrls, gatewayTimeoutMs: 50,
    webSocketFactory(url) {
      urls.push(url);
      if (urls.length === 1) return stalled;
      const ws = socket();
      queueMicrotask(() => ws.onopen?.({}));
      return ws;
    },
  });
  const dial = client.connect();
  await vi.advanceTimersByTimeAsync(51);
  await dial;
  expect(stalled.close).toHaveBeenCalledOnce();
  await client.disconnect();
  await client.connect();
  expect(urls).toEqual([...gatewayUrls, gatewayUrls[0]]);
  await client.dispose();
});

it('does not fall through to another Gate on disconnect', async () => {
  const factory = vi.fn(socket);
  const client = new PrivchatClient({ gatewayUrls, webSocketFactory: factory });
  const pending = expect(client.connect()).rejects.toThrow();
  await client.disconnect();
  await pending;
  expect(factory).toHaveBeenCalledTimes(1);
});

it('rejects ambiguous lists and WebSocket downgrades', () => {
  expect(() => new PrivchatClient({ gatewayUrls: [] })).toThrow();
  expect(() => new PrivchatClient({ gatewayUrls, url: 'wss://one' })).toThrow();
  expect(() => new PrivchatClient({ gatewayUrls: [...gatewayUrls, 'ws://two'] })).toThrow();
});

it('does not reuse a local ID on counter rollover or clock rollback', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
  const ids = new Set(Array.from({ length: 5000 }, generateLocalMessageId));
  clock.mockReturnValue(1_899_999_999_999);
  ids.add(generateLocalMessageId());
  expect(ids.size).toBe(5001);
});
