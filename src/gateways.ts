import { WebSocketConnector, type TransportConnector, type TransportClientOptions } from '@msgtrans/client';

/** One bounded pass per transport dial. Reconnect starts at the next Gate.
 * Explicitly configured peers must serve the same account and trust domain. */
export function gatewayConnector(
  urls: readonly string[],
  timeoutMs: number,
  options: TransportClientOptions,
): TransportConnector {
  if (options.url !== undefined || options.connector !== undefined || urls.length === 0) {
    throw new Error('gatewayUrls requires a nonempty list and no url or connector');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error('Invalid gatewayTimeoutMs');
  }
  const gates = [...new Set(urls)].map(url => {
    const parsed = new URL(url);
    if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.hash || parsed.protocol !== new URL(urls[0]!).protocol) {
      throw new Error('Gateways must use the same WebSocket scheme without credentials or fragments');
    }
    return new WebSocketConnector({
      url, protocols: options.protocols, webSocketFactory: options.webSocketFactory,
      onTextFrame: options.onTextFrame, maxBufferedBytes: options.maxBufferedBytes, limits: options.limits,
    });
  });
  let next = 0;
  return {
    async connect({ signal }) {
      let failure: unknown;
      for (let i = 0; i < gates.length; i++) {
        if (signal.aborted) throw new Error('Gate connection cancelled');
        const gate = gates[next]!;
        next = (next + 1) % gates.length;
        const attempt = new AbortController();
        const cancel = () => attempt.abort();
        signal.addEventListener('abort', cancel, { once: true });
        const timer = setTimeout(cancel, timeoutMs);
        try {
          return await gate.connect({ signal: attempt.signal });
        } catch (error) {
          failure = error;
          if (signal.aborted) throw error;
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
        }
      }
      throw failure;
    },
  };
}
