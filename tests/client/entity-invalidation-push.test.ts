import { Packet, PacketType } from '@msgtrans/client';
import { describe, expect, it, vi } from 'vitest';
import {
  ENTITY_INVALIDATION_PUSH_TOPIC_V1,
  MessageType,
  PrivchatClient,
  encodeEntityInvalidationBatch,
  encodePushMessageRequest,
  encodePushBatchRequest,
  type PushMessageRequest,
  type SequencedSdkEvent,
} from '../../src/index.js';
import { FakeTransport } from './fake-transport.js';

const invalidationPush = (): PushMessageRequest => ({
  setting: { need_receipt: false, signal: 0 },
  msg_key: 'entity-42',
  server_message_id: '9007199254740993',
  message_seq: 0,
  local_message_id: '0',
  stream_no: '',
  stream_seq: 0,
  stream_flag: 0,
  timestamp: 1_780_000_000,
  channel_id: '0',
  channel_type: 0,
  message_type: 5,
  expire: 0,
  topic: ENTITY_INVALIDATION_PUSH_TOPIC_V1,
  from_uid: '0',
  payload: encodeEntityInvalidationBatch({
    schema_version: 1,
    notification_id: '9007199254740993',
    committed_at_ms: 1_780_000_000_123,
    items: [{
      entity_type: 'friend',
      entity_id: '9007199254740995',
      target_version: '9007199254740997',
      mutation_hint: 'upsert',
    }],
  }),
  deleted: false,
});

const fireInvalidation = (transport: FakeTransport): void => {
  transport.fireMessage(new Packet({
    packetType: PacketType.OneWay,
    messageId: 0,
    bizType: MessageType.PushMessageRequest,
    payload: encodePushMessageRequest(invalidationPush()),
  }));
};

const replaceEntitySync = (
  client: PrivchatClient,
  sync: (entityType: string, scope?: string) => Promise<string | undefined>,
): void => {
  Object.defineProperty(client, 'syncInvalidatedEntity', { value: sync });
};

describe('entity invalidation control push', () => {
  it('coalesces duplicate hints, syncs first, and never emits a chat message', async () => {
    const transport = new FakeTransport();
    const client = new PrivchatClient({ transport });
    await client.connect();
    const sync = vi.fn().mockResolvedValue('42');
    replaceEntitySync(client, sync);
    const events: SequencedSdkEvent[] = [];
    client.observeEvents((event) => events.push(event));

    fireInvalidation(transport);
    fireInvalidation(transport);

    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      expect(events.some((entry) => entry.event.type === 'entity_changed')).toBe(true);
    });
    expect(events.some((entry) => entry.event.type === 'message_received')).toBe(false);
    const changed = events.find((entry) => entry.event.type === 'entity_changed')?.event;
    expect(changed).toMatchObject({
      type: 'entity_changed',
      entity_type: 'friend',
      version: '42',
      mutation_hint: 'unknown',
    });
  });

  it('preserves a user scope for targeted incremental sync', async () => {
    const transport = new FakeTransport();
    const client = new PrivchatClient({ transport });
    await client.connect();
    const sync = vi.fn().mockResolvedValue('44');
    replaceEntitySync(client, sync);
    const push = invalidationPush();
    push.payload = encodeEntityInvalidationBatch({
      schema_version: 1,
      notification_id: '9007199254740994',
      committed_at_ms: 1_780_000_000_124,
      items: [{
        entity_type: 'user',
        entity_id: '100000023',
        scope: '100000023',
        target_version: '0',
        mutation_hint: 'upsert',
      }],
    });

    transport.fireMessage(new Packet({
      packetType: PacketType.OneWay,
      messageId: 0,
      bizType: MessageType.PushMessageRequest,
      payload: encodePushMessageRequest(push),
    }));

    await vi.waitFor(() => expect(sync).toHaveBeenCalledWith('user', '100000023'));
  });

  it('retries a transient sync failure and emits only after success', async () => {
    const transport = new FakeTransport();
    const client = new PrivchatClient({ transport });
    await client.connect();
    const sync = vi.fn()
      .mockRejectedValueOnce(new Error('temporary network failure'))
      .mockResolvedValueOnce('43');
    replaceEntitySync(client, sync);
    const events: SequencedSdkEvent[] = [];
    client.observeEvents((event) => events.push(event));

    fireInvalidation(transport);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2), { timeout: 1_500 });
    expect(events.filter((entry) => entry.event.type === 'entity_changed')).toHaveLength(1);
    expect(events.some((entry) => entry.event.type === 'message_received')).toBe(false);
  });
});

it('syncs scoped group_member pages and persists the composite tombstone watermark', async () => {
  const { CacheDB } = await import('../../src/cache-idb.js');
  const { uniqueDbName } = await import('./unique-db.js');
  const db = new CacheDB(uniqueDbName('roster'));
  const transport = new FakeTransport();
  const client = new PrivchatClient({ transport, cache: { enabled: true, db } });
  await client.connect();
  const id = '9007199254740993';
  const rpc = vi.fn()
    .mockResolvedValueOnce({ items: [
      { entity_id: id + ':7', version: 1, payload: { role: 1 } },
      { entity_id: id + ':8', version: 2, payload: { alias: 'Jo' } },
    ], next_version: 2, has_more: true })
    .mockResolvedValueOnce({ items: [
      { entity_id: id + ':7', version: 3, deleted: true },
    ], next_version: 3 })
    .mockResolvedValueOnce({ items: [], next_version: 3, has_more: true });
  Object.defineProperty(client, 'rpcCallTyped', { value: rpc });
  const events: SequencedSdkEvent[] = [];
  client.observeEvents(event => events.push(event));
  const push = invalidationPush();
  push.payload = encodeEntityInvalidationBatch({
    schema_version: 1, notification_id: '12', committed_at_ms: 1_780_000_000_124,
    items: [{ entity_type: 'group_member', entity_id: '7', scope: 'group:' + id,
      target_version: '0', mutation_hint: 'upsert' }],
  });
  transport.fireMessage(new Packet({
    packetType: PacketType.OneWay, messageId: 0, bizType: MessageType.PushMessageRequest,
    payload: encodePushMessageRequest(push),
  }));
  await vi.waitFor(() => expect(events.map(e => e.event)).toContainEqual(
    expect.objectContaining({ type: 'entity_changed', entity_type: 'group_member', version: '3' }),
  ), { timeout: 5000 });
  expect(await client.cachedGroupMembers(id)).toMatchObject([{ user_id: '8', alias: 'Jo' }]);
  await expect(client.syncGroupMembers(id)).rejects.toThrow('stalled');
  expect(rpc.mock.calls.map(([, req]) => [req.scope, req.since_version]))
    .toEqual([[id, 0], [id, 2], [id, 3]]);
  await db.delete();
});

it('rolls back a failed roster page and retries from the previous watermark', async () => {
  const { CacheDB } = await import('../../src/cache-idb.js');
  const { uniqueDbName } = await import('./unique-db.js');
  const db = new CacheDB(uniqueDbName('roster-rollback'));
  const client = new PrivchatClient({ transport: new FakeTransport(), cache: { enabled: true, db } });
  const rpc = vi.fn().mockResolvedValue({
    items: [{ entity_id: '23:7', version: 1, payload: { role: 1 } }], next_version: 1,
  });
  Object.defineProperty(client, 'rpcCallTyped', { value: rpc });
  const write = vi.spyOn(db.group_members, 'bulkPut').mockRejectedValueOnce(new Error('disk full'));
  await expect(client.syncGroupMembers(23)).rejects.toThrow('disk full');
  write.mockRestore();
  expect(await client.cachedGroupMemberCount('23')).toBe(0);
  await client.syncGroupMembers(23);
  expect(rpc.mock.calls.map(([, req]) => req.since_version)).toEqual([0, 0]);
  expect(await client.cachedGroupMembers('23')).toMatchObject([{ user_id: '7', role: 'owner' }]);
  await db.delete();
});

it('resumes a 10,001-member roster at the page budget and applies subsequent removals', async () => {
  const { CacheDB } = await import('../../src/cache-idb.js');
  const { uniqueDbName } = await import('./unique-db.js');
  const db = new CacheDB(uniqueDbName('large-roster'));
  const client = new PrivchatClient({ transport: new FakeTransport(), cache: { enabled: true, db } });
  const group = '9007199254740995';
  const starts: number[] = [];
  const uid = (index: number) => String(9007199254740993n + BigInt(index));
  const rpc = async (_route: string, req: { scope: string; since_version: number; limit: number }) => {
    expect(req.scope).toBe(group);
    const start = req.since_version;
    starts.push(start);
    if (start === 10001) return {
      items: [1, 200, 10001].map((id, i) => ({
        entity_id: group + ':' + uid(id), version: 10002 + i, deleted: true,
      })),
      next_version: 10004,
    };
    const next = Math.min(start + req.limit, 10001);
    return {
      items: Array.from({ length: next - start }, (_, i) => {
        const version = start + i + 1;
        return { entity_id: group + ':' + uid(version), version, payload: { role: 0 } };
      }),
      next_version: next, has_more: next < 10001,
    };
  };
  Object.defineProperty(client, 'rpcCallTyped', { value: rpc });
  try {
    await expect(client.syncGroupMembers(group)).rejects.toThrow('page budget');
    expect(await client.cachedGroupMemberCount(group)).toBe(10000);
    expect(await client.syncGroupMembers(group)).toBe(1);
    expect(await client.syncGroupMembers(group)).toBe(3);
    expect(starts).toEqual([...Array.from({ length: 51 }, (_, i) => i * 200), 10001]);
    const ids = new Set((await client.cachedGroupMembers(group)).map(row => row.user_id));
    expect(ids.size).toBe(9998);
    for (const id of [1, 200, 10001]) expect(ids.has(uid(id))).toBe(false);
    for (const id of [2, 199, 201, 10000]) expect(ids.has(uid(id))).toBe(true);
  } finally {
    await db.delete();
  }
}, 60000);

it.each([false, true])('repairs canonical mutations without inserting the event as a message (batch=%s)', async batch => {
  const transport = new FakeTransport();
  const client = new PrivchatClient({ transport });
  await client.connect();
  const syncChannel = vi.fn().mockResolvedValue({ status: 'synced' });
  Object.defineProperty(client, 'syncEngine', { value: { syncChannel } });
  const events: SequencedSdkEvent[] = [];
  client.observeEvents(event => events.push(event));
  const push = {
    ...invalidationPush(), channel_id: '9007199254740995', channel_type: 2,
    message_seq: 13, topic: 'timeline.canonical.v1',
  };
  const fire = () => transport.fireMessage(new Packet({
    packetType: PacketType.OneWay, messageId: 0,
    bizType: batch ? MessageType.PushBatchRequest : MessageType.PushMessageRequest,
    payload: batch ? encodePushBatchRequest({ messages: [push] }) : encodePushMessageRequest(push),
  }));
  fire();
  fire();
  await vi.waitFor(() => expect(syncChannel).toHaveBeenCalledWith(push.channel_id, 2));
  expect(syncChannel).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(events)).not.toContain('timeline.canonical.v1');
  await client.dispose();
});
