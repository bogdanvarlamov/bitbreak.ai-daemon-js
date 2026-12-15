// Following with late entries (5.1), on two daemons. A node cut off from the other keeps writing.
// Once it reconnects, the other daemon receives its entry late, and the entry sorts before one that
// daemon's followers were given already. GET /v0.2/entries still returns it: to a long poll waiting
// from the cursor past that entry, and to a cursor taken before the cut. bitbreak follow, running all
// along, prints it once it arrives.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startDaemon, type RunningDaemon } from '../src/index.js';
import { call, ok, spawnCli, testConfig, tmpDir, until } from './helpers.js';

const T = { timeout: 180000 };

const get = (d: RunningDaemon, route: string, query?: Record<string, string | number | undefined>) =>
  call(d, 'GET', route, { query });
const post = (d: RunningDaemon, route: string, json: unknown = {}) => call(d, 'POST', route, { json });

const deny = async () => true;
/** Connection gater checks that refuse every dial, and every connection either way. */
const DENY_ALL = {
  denyDialPeer: deny,
  denyDialMultiaddr: deny,
  denyInboundConnection: deny,
  denyOutboundConnection: deny,
};
/** The libp2p node under a daemon's SDK node, from the SDK's internals, as the SDK's own late-entries test reaches it. */
const libp2pOf = (d: RunningDaemon) => (d.node as any).held.peer.ipfs.libp2p;

/** Cut a daemon's node off: close its connections and refuse new ones, until reconnect(). It keeps writing to its log. */
async function cutOff(d: RunningDaemon) {
  const libp2p = libp2pOf(d);
  Object.assign(libp2p.components.connectionGater, DENY_ALL);
  await Promise.all(libp2p.getPeers().map((p: unknown) => libp2p.hangUp(p)));
}

/** Let a cut-off node connect again. It redials the addresses in its colony details on its own. */
function reconnect(d: RunningDaemon) {
  const gater = libp2pOf(d).components.connectionGater;
  for (const k of Object.keys(DENY_ALL)) delete gater[k];
}

/** bitbreak follow --filter work --json, running: the hashes of the entries it printed, in order. */
function follower(dataDir: string) {
  const child = spawnCli(dataDir, ['follow', '--filter', 'work', '--json']);
  const printed: string[] = [];
  let partial = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => {
    const lines = (partial + s).split('\n');
    partial = lines.pop()!;
    for (const line of lines) if (line.trim()) printed.push(JSON.parse(line).hash);
  });
  child.stdin.end();
  return { printed, stop: () => child.kill() };
}

describe('following late entries', { concurrency: false }, () => {
  let b: RunningDaemon; // the daemon whose followers get the late entry
  let n: RunningDaemon; // the daemon that is cut off
  let following: ReturnType<typeof follower> | undefined;

  before(async () => {
    const dir = tmpDir('late');
    [b, n] = await Promise.all([
      startDaemon(testConfig(path.join(dir, 'b'), {}, 'b')),
      startDaemon(testConfig(path.join(dir, 'n'), {}, 'n')),
    ]);
    await ok(post(b, 'colony/found', { name: 'late', private: true }));
    const { details } = await ok(post(b, 'invitations', { key: n.node.key }));
    await ok(post(n, 'colony/open', { details }));
    await until(async () => (await ok(get(n, 'needs'))).invitation, 30000, 'N to see its invitation');
    await ok(post(n, 'join'));
    await until(
      async () => (await ok(get(b, 'colony'))).foundingMembers.includes(n.node.key),
      30000,
      'B to see N join',
    );
  });
  after(async () => {
    following?.stop();
    await Promise.all([b?.stop(), n?.stop()]);
  });

  test('an entry that arrives late is returned to a long poll, a resumed cursor and bitbreak follow', T, async () => {
    const note = async (d: RunningDaemon, text: string): Promise<string> =>
      (await ok(post(d, 'records', { kind: 'rec:test/note', content: { text } }))).entry;
    const notes = async (d: RunningDaemon): Promise<string[]> =>
      (await ok(get(d, 'entries', { kind: 'rec:test/note' }))).entries.map((e: any) => e.hash);
    following = follower(b.dataDir);

    const first = await note(b, 'before the cut');
    await until(async () => (await notes(n)).includes(first), 30000, 'N to replay the first note');
    const beforeCut = (await ok(get(b, 'entries', { named: 'work' }))).cursor;

    await cutOff(n);
    await until(async () => (await ok(get(n, 'status'))).peers === 0, 30000, 'N to be cut off');
    const one = await note(b, 'one');
    const two = await note(b, 'two');
    const given = await ok(get(b, 'entries', { named: 'work', cursor: beforeCut }));
    assert.deepEqual(
      given.entries.map((e: any) => e.hash),
      [one, two],
    );
    // N has seen neither note, so the note it writes now sorts before `two`.
    const late = await note(n, 'while cut off');
    assert.deepEqual(await notes(n), [first, late], 'nothing reached N');
    assert.deepEqual(await notes(b), [first, one, two], 'nothing reached B');
    await until(() => following!.printed.includes(two), 30000, 'bitbreak follow to print the notes');
    const waiting = get(b, 'entries', { named: 'work', cursor: given.cursor, wait: 90000 });

    reconnect(n);
    const woke = await ok(waiting);
    assert.deepEqual(
      woke.entries.map((e: any) => e.hash),
      [late],
      'the long poll returns the late entry',
    );
    const order = await notes(b);
    assert.ok(order.indexOf(late) < order.indexOf(two), 'the late entry sorts before one the follower was given');
    const resumed = await ok(get(b, 'entries', { named: 'work', cursor: beforeCut }));
    assert.deepEqual(
      resumed.entries.map((e: any) => e.hash),
      order.filter((h) => h !== first),
      'a cursor from before the cut returns the three notes after it, in log order',
    );
    await until(() => following!.printed.includes(late), 30000, 'bitbreak follow to print the late entry');
    assert.deepEqual(
      following.printed,
      [first, one, two, late],
      'bitbreak follow prints each entry once, as it arrives',
    );
  });
});
