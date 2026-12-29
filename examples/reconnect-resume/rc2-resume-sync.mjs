// RC-2 regression harness: unexpected disconnect → reconnect → resume sync.
//
// Deterministic (no reliance on cross-phase state / sleeps for correctness),
// standalone Node script against a live privchat-server. Kept per GPT's RC-2
// review as the long-term SDK regression for the reconnect / resume-sync /
// outbox / subscription-replay surface.
//
// Run (from privchat-sdk-typescript/, needs the SDK built into dist/):
//   npm run build
//   node examples/reconnect-resume/rc2-resume-sync.mjs [runs]
//   PRIVCHAT_HOST=127.0.0.1 PRIVCHAT_WS_PORT=9080 node examples/reconnect-resume/rc2-resume-sync.mjs 5
//
// PLATFORM mode: use authorized loopback tunnels and disposable test users.
// PRIVCHAT_WS_PORT=26380 PRIVCHAT_PLATFORM_PORT=26381 node examples/reconnect-resume/rc2-resume-sync.mjs 1
// Each run registers two users. Stop the batch on rate limiting.
//
// Hard assertions (per run): exactly one reconnect cycle, exactly one
// resume-sync round (sync/get_difference), peer's offline messages backfilled,
// the client's own offline-queued message auto-flushed + server_message_id
// backfilled + outbox drained, no duplicate ids, strict server PTS order and peer history preserved.
// Exit code 0 iff every run is green.

import 'fake-indexeddb/auto';
import { CacheDB } from '../../dist/cache-idb.js';
import { randomUUID } from 'node:crypto';
import { PrivchatClient } from '../../dist/index.js';

const HOST = process.env.PRIVCHAT_HOST ?? '127.0.0.1';
const PORT = process.env.PRIVCHAT_WS_PORT ?? '9080';
const URL = `ws://${HOST}:${PORT}/gate`;
const DT = 1; // DIRECT_SYNC_CHANNEL_TYPE
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reg(username, opts = {}) {
  const device_id = randomUUID();
  const c = new PrivchatClient({ url: URL, defaultTimeoutMs: 30_000, ...opts });
  await c.connect();
  const credentials = {
    username, password: randomUUID() + 'Aa9!', device_id,
    device_info: { device_id, device_type: 'web', app_id: 'rc2', device_name: 'rc2', app_version: '0.1.0' },
  };
  const platform = process.env.PRIVCHAT_PLATFORM_PORT;
  if (platform) {
    if (HOST !== '127.0.0.1' || !/^[1-9][0-9]{0,4}$/.test(platform)) throw Error('loopback only');
    const auth = async action => {
      const res = await fetch(`http://127.0.0.1:${platform}/app/auth/${action}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: credentials.password,
          ...(action === 'register' ? { mode: 'USERNAME_PASSWORD', nickname: username } : {}),
          device: { deviceId: device_id, platform: 'web', deviceName: 'RC2' } }),
      });
      const body = await res.json();
      if (!res.ok || !body.data?.accessToken) throw Error(`${action} HTTP ${res.status} code ${body.code}`);
      return body.data;
    };
    const registered = await auth('register');
    const login = await auth('login-username');
    if (!login.userId || String(login.userId) !== String(registered.userId)) throw Error('login identity mismatch');
    await c.authenticate(String(login.userId), login.accessToken, device_id);
    return { c, uid: String(login.userId) };
  }
  const registered = await c.rpcCallTyped('account/user/register', credentials);
  const r = await c.rpcCallTyped('account/auth/login', credentials);
  if (!r.user_id || String(r.user_id) !== String(registered.user_id)) throw Error('login identity mismatch');
  await c.authenticate(String(r.user_id), r.token, r.device_id);
  return { c, uid: String(r.user_id) };
}

const waitFor = async (pred, ms) => {
  const t = Date.now() + ms;
  while (Date.now() < t) { if (await pred()) return true; await sleep(50); }
  return false;
};

async function runOnce(i) {
  const sfx = `${randomUUID().slice(0, 10).replace('-', '')}${i}`;
  const A = await reg('rc2a_' + sfx, {
    reconnect: { enabled: true, initialDelayMs: 2000, maxDelayMs: 2500, multiplier: 1.5 },
    cache: { enabled: true, db: new CacheDB('rc2a-' + sfx) },
  });
  const B = await reg('rc2b_' + sfx);

  const states = [];
  let reconnectAttempts = 0;
  const off = A.c.observeEvents((ev) => {
    if (ev?.event?.type === 'connection_state_changed') {
      const st = ev.event.state;
      states.push(st);
      if (st === 'connecting' || st === 'reconnecting') reconnectAttempts++;
    }
  });

  const hit = (await A.c.accountSearch('rc2b_' + sfx)).users.find(u => String(u.user_id) === B.uid);
  if (!hit?.search_session_id) throw Error('no matching search session');
  await A.c.friendApply(Number(B.uid), 'hi', 'search', hit.search_session_id);
  await B.c.friendAccept(Number(A.uid), 'ok');
  const dm = await A.c.channelDirectGetOrCreate(Number(B.uid), 'rc2', 'rc2');
  const cid = String(dm.channel_id);
  await B.c.channelDirectGetOrCreate(Number(A.uid), 'rc2', 'rc2');
  await A.c.subscribeChannel(cid, DT);
  await B.c.subscribeChannel(cid, DT);
  const seed = await A.c.sendTextMessage({ channel_id: cid, channel_type: DT, from_uid: A.uid, content: 'seed@' + sfx });
  await sleep(300);
  await A.c.openConversation(cid, DT);

  // Count resume-sync rounds by wrapping the difference RPC on this instance.
  let syncDiffCalls = 0;
  const orig = A.c.rpcCallTyped.bind(A.c);
  A.c.rpcCallTyped = (route, ...a) => { if (route === 'sync/get_difference') syncDiffCalls++; return orig(route, ...a); };
  const diffBefore = syncDiffCalls;

  await A.c.simulateUnexpectedDisconnect();
  const q = await A.c.sendTextMessage({ channel_id: cid, channel_type: DT, from_uid: A.uid, content: 'offline@' + sfx });
  const queuedOk = q.status === 'queued';
  const offLid = q.local_message_id;

  const bIds = [];
  for (let k = 0; k < 2; k++) {
    const r = await B.c.sendTextMessage({ channel_id: cid, channel_type: DT, from_uid: B.uid, content: `gap${k}@${sfx}` });
    if (r.status === 'sent') bIds.push(r.response.server_message_id);
    await sleep(30);
  }

  const converged = await waitFor(async () => {
    if (A.c.connectionState() !== 'authenticated') return false;
    const ids = new Set(A.c.getCachedMessages(cid, DT).map((m) => m.server_message_id));
    if (!bIds.every((id) => ids.has(id))) return false;
    const pend = (await A.c.outboxEntries()).filter((e) => ['pending', 'sending', 'queued'].includes(e.status)).length;
    return pend === 0;
  }, 12_000);

  const msgs = A.c.getCachedMessages(cid, DT);
  const ids = msgs.map((m) => m.server_message_id).filter(Boolean);
  const dupes = ids.filter((id, idx) => ids.indexOf(id) !== idx);
  // Sender clocks may differ. A queued local echo can predate its later ACK.
  const times = msgs.map(m => Number(m.timestamp));
  const wallClockOrdered = times.every((v, i) => Number.isFinite(v) && (i === 0 || v >= times[i-1]));
  const seqs = msgs.map(m => BigInt(m.pts ?? 0));
  const ordered = seqs.every((v, idx) => v > 0n && (idx === 0 || v > seqs[idx - 1]));
  const history = (await B.c.messageHistory(cid, 50)).messages;
  const offMsg = msgs.find((m) => m.local_message_id === offLid);
  // A friendship notice may precede the four user messages.
  const expected = [seed.response?.server_message_id, ...bIds, offMsg?.server_message_id].map(String);
  const peerMatches = expected.length === 4 && new Set(expected).size === 4 &&
    expected.every(id => ids.includes(id)) && history.length === ids.length &&
    msgs.length === ids.length && msgs.every(m =>
      history.filter(h => String(h.message_id) === String(m.server_message_id) &&
        String(h.message_seq) === String(m.pts)).length === 1);
  const offbox = await A.c.outboxEntries();

  off();
  await A.c.disconnect();
  await B.c.disconnect();
  await A.c.dispose?.();

  return {
    run: i, converged, queuedOk, reconnectAttempts, syncRounds: syncDiffCalls - diffBefore,
    backfilled: bIds.filter((id) => new Set(ids).has(id)).length,
    offlineSent: !!offMsg?.server_message_id, dupes: dupes.length, ordered, peerMatches, wallClockOrdered, outboxLeft: offbox.length,
    statesSeq: states.join('>'),
  };
}

const N = Number(process.argv[2] || (process.env.PRIVCHAT_PLATFORM_PORT ? 1 : 3));
if (!Number.isSafeInteger(N) || N < 1) throw Error('expected positive run count');
const results = [];
for (let i = 1; i <= N; i++) {
  try { results.push(await runOnce(i)); }
  catch (e) {
    const limited = /HTTP 429/.test(e?.message);
    results.push({ run: i, error: limited ? 'HTTP 429' : e?.message?.slice(0, 160) });
    if (limited) break;
  }
}
let green = 0;
for (const r of results) {
  const ok = !r.error && r.converged && r.reconnectAttempts === 1 && r.syncRounds === 1 &&
    r.backfilled === 2 && r.offlineSent && r.dupes === 0 && r.ordered && r.peerMatches && r.queuedOk && r.outboxLeft === 0;
  if (ok) green++;
  console.log((ok ? '[PASS] ' : '[FAIL] ') + JSON.stringify(r));
}
console.log(`\nRC-2 resume-sync: ${green}/${results.length} green`);
process.exit(green === results.length ? 0 : 1);
