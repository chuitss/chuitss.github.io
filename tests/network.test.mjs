// Run with node --import tsx --test tests/network.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { StaticP2pRoomTransport } from '../src/game/staticRoomTransport.ts';
import { buildOutgoingPlan, computeRemainingChunkIndices } from '../src/utils/fileTransferEngine.ts';
import { CHUNK_SIZE_BYTES, RELAY_CHUNK_SIZE_BYTES, UnifiedFileReceiver,
  encodeBinaryChunkFrame, decodeBinaryChunkFrame } from '../src/utils/p2pProtocol.ts';

test('resume a large transfer with gaps and a partial final chunk', () => {
  const data = randomBytes(5 * 1024 * 1024 + 19);
  const files = [{name:'test.bin', size:data.length, type:'application/octet-stream'}];
  const direct = buildOutgoingPlan(files, CHUNK_SIZE_BYTES);
  const relay = buildOutgoingPlan(files, RELAY_CHUNK_SIZE_BYTES);
  const rx = new UnifiedFileReceiver('test', direct.descriptors);
  const chunk = (i, size) => data.subarray(i * size, (i + 1) * size);
  for (let i = 0; i < 100; i++) {
    if (i === 17) continue;
    const frame = decodeBinaryChunkFrame(encodeBinaryChunkFrame('test', 0, i, chunk(i, direct.chunkSize)));
    rx.addChunk(0, frame.chunkIndex, frame.payload);
  }
  const [report] = rx.getResumeState();
  assert.equal(report.missing.length, 64);
  const pending = computeRemainingChunkIndices(relay.totalChunks, new Set([17]), report);
  assert.equal(pending.length, relay.totalChunks - 99);
  for (const i of pending) rx.addChunk(0, i, chunk(i, relay.chunkSize));
  const hash = createHash('sha256').update(data).digest('hex');
  rx.setExpectedFileSha256(0, hash);
  assert.equal(rx.verifyFile(0).sha256, hash);
});

test('direct to relay to direct preserves sequence and ignores unrelated broadcasts', () => {
  const seen = [];
  const guest = new StaticP2pRoomTransport({onMessage: m => seen.push(m.state.seq),
    onClose() {}, onConnectingChange() {}});
  guest.role = 'guest';
  guest.guestJoined = true;
  const frame = (via, seq) => guest.handleGuestEnvelope({guestId:'*', kind:'h2c',
    payload:{type:'arena_snapshot',state:{seq}}}, via);
  guest.guestLink = 'peer';
  frame('peer', 980);
  frame('mqtt', 1);
  frame('peer', 981);
  guest.guestLink = 'mqtt';
  frame('mqtt', 2);
  frame('mqtt', 4);
  guest.guestLink = 'peer';
  frame('peer', 990);
  assert.deepEqual(seen, [1,2,3,5,6]);
});

test('guest leaving in a match becomes a bot only until the lobby; the slot can be reused', (t) => {
  const events = [];
  const host = new StaticP2pRoomTransport({
    onMessage: msg => events.push(msg), onClose() {}, onConnectingChange() {},
  });
  // Supply an offline host without opening real broker/peer connections.
  host.role = 'host';
  host.roomCode = 'TEST';
  host.slots = [
    {id: 0, type: 'human', label: 'Host'},
    {id: 1, type: 'bot', label: 'Practice bot'},
    {id: 2, type: 'empty', label: 'Free'},
    {id: 3, type: 'empty', label: 'Free'},
  ];
  t.mock.method(host, 'ensureHostTickLoop', () => {});
  const receive = (id, msg) => host.handleRemoteClientPayload(id, msg, 'bc');
  receive('first', {type: 'join_room', code: 'TEST', playerName: 'First'});
  host.send({type: 'start_match'});
  assert.equal(host.arena.tanks.find(t => t.id === 2).isBot, false);
  receive('first', {type: 'leave_room'});
  assert.equal(host.arena.tanks.find(t => t.id === 2).isBot, true);
  host.send({type: 'return_lobby'});
  const room = events.at(-1).room;
  assert.equal(room.inGame, false);
  assert.equal(room.slots[2].type, 'empty');
  assert.equal(room.slots[2].connected, false);
  assert.equal(room.slots[1].type, 'bot');
  host.send({type: 'start_match'});
  assert.deepEqual(host.arena.tanks.map(t => t.id), [0, 1]);
  host.send({type: 'return_lobby'});
  receive('next', {type: 'join_room', code: 'TEST', playerName: 'Next guest'});
  assert.equal(events.at(-1).room.slots[2].label, 'Next guest');
});
