import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GAMES,
  extractDomainLabel,
  filterGames,
  isValidGameUrl,
  normalizeGameUrl,
  parseGamesImport,
  validateGameInput,
} from './games';
import { buildQrPayload, contrastRatioHex, type QrPayloadFields } from './qr';
import { renderQrPreview, type PreviewRequest } from './qrPreview';
import { resolveHubRoute } from './hubRoute';
import {
  decodeMqttPackets,
  encodeConnect,
  encodePingreq,
  encodePublish,
  encodeRemainingLength,
  encodeSubscribe,
  encodeUnsubscribe,
} from './mqttLite';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  buildConnectUrl,
  formatBytes,
  generateShortCode,
  IncomingFileAssembler,
  IndexedChunkReceiver,
  sanitizeRoomCode,
  sanitizeShortCode,
  sliceBufferIntoChunks,
} from './p2pProtocol';

test('games: URL normalization and validation work as expected', () => {
  assert.equal(normalizeGameUrl('example.com/game'), 'https://example.com/game');
  assert.equal(normalizeGameUrl('http://localhost:8080/game'), 'http://localhost:8080/game');
  assert.equal(normalizeGameUrl('./demo-games/snake.html'), './demo-games/snake.html');

  assert.equal(isValidGameUrl('https://itch.io/embed/123'), true);
  assert.equal(isValidGameUrl('./demo-games/snake.html'), true);
  assert.equal(isValidGameUrl('not a valid url'), false);

  const invalid = validateGameInput({ title: '', url: 'bad' });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.title);
  assert.ok(invalid.errors.url);

  const valid = validateGameInput({ title: 'Space Shooter', url: 'mygame.github.io/play' });
  assert.equal(valid.valid, true);
});

test('games: filtering and JSON import validation', () => {
  const sample = [
    {
      id: 'g1',
      title: 'Неоновая змейка',
      url: 'https://example.com/snake',
      genre: 'Аркада',
      description: 'Классика',
      openMode: 'embed' as const,
      createdAt: 1,
    },
    {
      id: 'g2',
      title: 'Шахматы',
      url: 'https://example.com/chess',
      genre: 'Стратегия',
      description: 'Настольная игра',
      openMode: 'tab' as const,
      createdAt: 2,
    },
  ];
  const filtered = filterGames(sample, 'змейка', 'Все');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'g1');
  assert.equal(DEFAULT_GAMES.length, 3);
  assert.equal(DEFAULT_GAMES[0].title, 'AstroMine');
  assert.equal(DEFAULT_GAMES[0].url, '/astromine/');
  assert.equal(DEFAULT_GAMES[0].openMode, 'tab');
  assert.equal(extractDomainLabel(DEFAULT_GAMES[0].url), 'На этом сайте');
  assert.deepEqual(filterGames(DEFAULT_GAMES, 'тоннели', 'Приключения').map(g => g.id), ['astromine']);
  assert.equal(DEFAULT_GAMES[1].id, 'tanks-in-maze');
  assert.equal(DEFAULT_GAMES[1].title, 'Танки в лабиринте');
  assert.equal(DEFAULT_GAMES[1].openMode, 'tab');
  assert.equal(DEFAULT_GAMES[1].isBuiltIn, undefined);
  assert.equal(DEFAULT_GAMES[1].url, 'https://tanki-v-labirinte.ai.studio/');
  assert.equal(extractDomainLabel(DEFAULT_GAMES[1].url), 'tanki-v-labirinte.ai.studio');
  assert.equal(extractDomainLabel('./#game/tanks-in-maze'), 'Встроенная');

  const pong = DEFAULT_GAMES.find(game => game.id === 'pong');
  assert.equal(pong?.isBuiltIn, true);
  assert.equal(pong?.openMode, 'embed');
  assert.equal(pong?.url, './#game/pong');
  assert.equal(resolveHubRoute(pong!.url.slice(2), '').builtInGame, 'pong');

  const okImport = parseGamesImport(
    JSON.stringify([{ title: 'Platformer', url: 'https://user.github.io/jump', genre: 'Платформер' }])
  );
  assert.equal(okImport.ok, true);
  if (okImport.ok) {
    assert.equal(okImport.games.length, 1);
    assert.equal(okImport.games[0].url, 'https://user.github.io/jump');
  }

  const badImport = parseGamesImport('{invalid json');
  assert.equal(badImport.ok, false);
});

test('qr: builds payloads for url, text, wifi, email and checks contrast', () => {
  const urlRes = buildQrPayload('url', {
    text: '',
    url: 'github.com/user/repo',
    wifiSsid: '',
    wifiPassword: '',
    wifiEncryption: 'WPA',
    wifiHidden: false,
    emailAddress: '',
    emailSubject: '',
    emailBody: '',
  });
  assert.equal(urlRes.payload, 'https://github.com/user/repo');

  const wifiRes = buildQrPayload('wifi', {
    text: '',
    url: '',
    wifiSsid: 'Home;WiFi',
    wifiPassword: 'pass:word',
    wifiEncryption: 'WPA',
    wifiHidden: true,
    emailAddress: '',
    emailSubject: '',
    emailBody: '',
  });
  assert.equal(wifiRes.payload, 'WIFI:T:WPA;S:Home\\;WiFi;P:pass\\:word;H:true;;');

  assert.ok(contrastRatioHex('#000000', '#FFFFFF') > 20);
  assert.ok(contrastRatioHex('#777777', '#888888') < 1.5);
});

test('mqttLite: encodes and decodes packets accurately including fragmented chunks', () => {
  const rem = encodeRemainingLength(300);
  assert.deepEqual(Array.from(rem), [172, 2]);

  const conn = encodeConnect('peer-123');
  assert.equal((conn[0] >> 4) & 0x0f, 1);

  const sub = encodeSubscribe(42, 'nexus/room-1');
  assert.equal((sub[0] >> 4) & 0x0f, 8);

  const ping = encodePingreq();
  assert.deepEqual(Array.from(ping), [0xc0, 0x00]);

  const pub = encodePublish('nexus/test', JSON.stringify({ hello: 'world' }));
  // Test fragmented TCP/WS frame reassembly
  const part1 = pub.slice(0, 6);
  const part2 = pub.slice(6);
  const r1 = decodeMqttPackets(part1);
  assert.equal(r1.packets.length, 0);
  assert.equal(r1.rest.length, 6);

  const combined = new Uint8Array(r1.rest.length + part2.length);
  combined.set(r1.rest, 0);
  combined.set(part2, r1.rest.length);
  const r2 = decodeMqttPackets(combined);
  assert.equal(r2.packets.length, 1);
  assert.equal(r2.packets[0].type, 'PUBLISH');
  if (r2.packets[0].type === 'PUBLISH') {
    assert.equal(r2.packets[0].topic, 'nexus/test');
    assert.equal(r2.packets[0].payload, '{"hello":"world"}');
  }
});

test('p2pProtocol: chunks buffer and reassembles multiple files cleanly', () => {
  assert.equal(formatBytes(0), '0 Б');
  assert.equal(formatBytes(1536), '1.50 КБ');
  assert.equal(sanitizeRoomCode('  My LAN Room!  '), 'my-lan-room');

  const data = new Uint8Array(1000);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const chunks = sliceBufferIntoChunks(data.buffer, 300);
  assert.equal(chunks.length, 4);

  const assembler = new IncomingFileAssembler(1000);
  assembler.handleControlFrame({
    kind: 'file-start',
    fileIndex: 0,
    name: 'test.bin',
    size: 1000,
    mime: 'application/octet-stream',
  });
  for (const ch of chunks) {
    assembler.pushBinaryChunk(ch);
  }
  assembler.handleControlFrame({ kind: 'file-end', fileIndex: 0 });
  const done = assembler.handleControlFrame({ kind: 'transfer-complete' });

  assert.equal(done, true);
  assert.equal(assembler.bytesReceived, 1000);
  assert.equal(assembler.completedFiles.length, 1);
  assert.equal(assembler.completedFiles[0].name, 'test.bin');
});

test('p2pProtocol: short code and one-step connect URL helpers', () => {
  const code = generateShortCode();
  assert.match(code, /^\d{4}$/);
  assert.equal(sanitizeShortCode('ab-48 29!'), '4829');
  const url = buildConnectUrl('https://chuitss.github.io/#p2p', '4829');
  assert.equal(url, 'https://chuitss.github.io/?connect=4829#p2p');

  const src = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
  const b64 = arrayBufferToBase64(src.buffer);
  const restored = new Uint8Array(base64ToArrayBuffer(b64));
  assert.deepEqual(Array.from(restored), Array.from(src));
});

test('mqttLite: encodes UNSUBSCRIBE with MQTT 3.1.1 header flags 0xA2', () => {
  const unsub = encodeUnsubscribe(0x0102, 'a/b');
  assert.equal(unsub[0], 0xa2);
  assert.equal(unsub[1], 7); // 2 byte packetId + 2 byte len + 3 byte topic
  assert.equal(unsub[2], 0x01);
  assert.equal(unsub[3], 0x02);
  assert.equal(unsub[4], 0x00);
  assert.equal(unsub[5], 0x03);
});

test('p2pProtocol: IndexedChunkReceiver handles out-of-order, duplicates, missing ranges, and multi-file splits', () => {
  const fileA = new Uint8Array(50);
  const fileB = new Uint8Array(0); // zero-byte file
  const fileC = new Uint8Array(75);
  for (let i = 0; i < fileA.length; i++) fileA[i] = (i * 7 + 3) & 0xff;
  for (let i = 0; i < fileC.length; i++) fileC[i] = (i * 13 + 11) & 0xff;

  const combined = new Uint8Array(fileA.length + fileB.length + fileC.length);
  combined.set(fileA, 0);
  combined.set(fileC, fileA.length);

  const chunks = sliceBufferIntoChunks(combined.buffer, 32); // 4 chunks (32, 32, 32, 29)
  assert.equal(chunks.length, 4);

  const receiver = new IndexedChunkReceiver(chunks.length, [
    { name: 'a.bin', size: 50, type: 'application/octet-stream' },
    { name: 'empty.txt', size: 0, type: 'text/plain' },
    { name: 'c.bin', size: 75, type: 'application/octet-stream' },
  ]);

  assert.equal(receiver.addChunk(2, new Uint8Array(chunks[2])), true);
  assert.equal(receiver.addChunk(0, new Uint8Array(chunks[0])), true);
  assert.equal(receiver.addChunk(2, new Uint8Array(chunks[2])), false); // duplicate
  assert.equal(receiver.addChunk(99, new Uint8Array(chunks[0])), false); // out of bounds
  assert.deepEqual(receiver.getMissing(3), [1]);
  assert.deepEqual(receiver.getMissing(), [1, 3]);
  assert.equal(receiver.isComplete(), false);

  assert.equal(receiver.addChunk(3, new Uint8Array(chunks[3])), true);
  assert.deepEqual(receiver.getMissing(), [1]);
  assert.equal(receiver.addChunk(1, new Uint8Array(chunks[1])), true);
  assert.equal(receiver.isComplete(), true);
  assert.equal(receiver.bytesReceived, 125);

  const files = receiver.buildFileParts();
  assert.equal(files.length, 3);

  const flatten = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  };

  assert.deepEqual(Array.from(flatten(files[0].parts)), Array.from(fileA));
  assert.deepEqual(Array.from(flatten(files[1].parts)), []);
  assert.deepEqual(Array.from(flatten(files[2].parts)), Array.from(fileC));

  // Pure zero-byte transfer completes immediately
  const zeroOnly = new IndexedChunkReceiver(0, [{ name: 'z.txt', size: 0, type: 'text/plain' }]);
  assert.equal(zeroOnly.isComplete(), true);
  assert.equal(zeroOnly.buildFileParts()[0].parts.length, 0);
});

import crypto from 'node:crypto';
import {
  normalizeWsUrl,
  parseIceServersResponse,
  resolveGameWsUrl,
} from '../config/network';
import { RollingRtt, SequenceGapTracker } from './diagnostics';
import {
  applySenderProtocolEvent,
  buildOutgoingPlan,
  computeRemainingChunkIndices,
  createSenderTransferState,
} from './fileTransferEngine';
import {
  decodeBinaryChunkFrame,
  encodeBinaryChunkFrame,
  MAX_TOTAL_TRANSFER_BYTES,
  sanitizeFileName,
  UnifiedFileReceiver,
  validateTransferMetadata,
} from './p2pProtocol';
import { sha256Hex, Sha256Hasher } from './sha256';

test('network config: resolveGameWsUrl handles custom domains, github.io, localhost, and explicit VITE_WS_URL', () => {
  assert.equal(normalizeWsUrl('https://bad.example.com/ws'), null);
  assert.equal(normalizeWsUrl('wss://relay.example.com/ws'), 'wss://relay.example.com/ws');

  // Custom domain on GitHub Pages must NOT probe /ws
  assert.equal(
    resolveGameWsUrl({ hostname: 'chuitss.com', host: 'chuitss.com', protocol: 'https:' }),
    null
  );
  // *.github.io must NOT probe /ws
  assert.equal(
    resolveGameWsUrl({ hostname: 'user.github.io', host: 'user.github.io', protocol: 'https:' }),
    null
  );
  // Explicit VITE_WS_URL wins even on custom domain
  assert.equal(
    resolveGameWsUrl({
      hostname: 'chuitss.com',
      host: 'chuitss.com',
      protocol: 'https:',
      wsUrl: 'wss://ws.chuitss.com/ws',
    }),
    'wss://ws.chuitss.com/ws'
  );
  // Local dev server resolves to /ws
  assert.equal(
    resolveGameWsUrl({ hostname: 'localhost', host: 'localhost:3000', protocol: 'http:' }),
    'ws://localhost:3000/ws'
  );
  assert.equal(
    resolveGameWsUrl({ hostname: '192.168.1.42', host: '192.168.1.42:3000', protocol: 'http:' }),
    'ws://192.168.1.42:3000/ws'
  );
});

test('sha256: matches node:crypto digest for empty, short, and multi-block incremental input', () => {
  const cases = [
    new Uint8Array(0),
    new TextEncoder().encode('hello chuits hub'),
    (() => {
      const b = new Uint8Array(150_000);
      for (let i = 0; i < b.length; i++) b[i] = (i * 31 + 17) & 0xff;
      return b;
    })(),
  ];

  for (const data of cases) {
    const expected = crypto.createHash('sha256').update(data).digest('hex');
    assert.equal(sha256Hex(data), expected);

    // Incremental feed in irregular slices
    const inc = new Sha256Hasher();
    for (let off = 0; off < data.length; off += 4099) {
      inc.update(data.subarray(off, Math.min(data.length, off + 4099)));
    }
    assert.equal(inc.digestHex(), expected);
  }
});

test('p2pProtocol: binary chunk framing roundtrip and metadata validation', () => {
  const payload = new Uint8Array([1, 2, 3, 250, 255, 0, 42]);
  const frame = encodeBinaryChunkFrame('tr-abc-123', 2, 17, payload);
  const decoded = decodeBinaryChunkFrame(frame);
  assert.ok(decoded);
  assert.equal(decoded.transferId, 'tr-abc-123');
  assert.equal(decoded.fileIndex, 2);
  assert.equal(decoded.chunkIndex, 17);
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));

  // Corrupted magic byte rejected
  const corrupt = new Uint8Array(frame.slice(0));
  corrupt[0] = 0x00;
  assert.equal(decodeBinaryChunkFrame(corrupt.buffer), null);

  // Path traversal sanitized (no slashes, no '..')
  assert.equal(sanitizeFileName('../../etc/passwd'), '._._etc_passwd');
  assert.equal(sanitizeFileName(''), 'file');

  // Metadata validation
  assert.equal(validateTransferMetadata([], 0).ok, false);
  assert.equal(
    validateTransferMetadata([{ name: 'a.bin', size: 10, type: 'application/octet-stream' }], 10).ok,
    true
  );
  assert.equal(
    validateTransferMetadata([{ name: 'big.bin', size: MAX_TOTAL_TRANSFER_BYTES + 1, type: 'application/octet-stream' }], MAX_TOTAL_TRANSFER_BYTES + 1).ok,
    false
  );
});

test('UnifiedFileReceiver: verifies multi-file + 0-byte, out-of-order, dupes, and rejects bad SHA-256 / incomplete', () => {
  const file0 = new Uint8Array(2500);
  for (let i = 0; i < file0.length; i++) file0[i] = (i * 19 + 5) & 0xff;
  const hash0 = sha256Hex(file0);
  const hashEmpty = sha256Hex(new Uint8Array(0));

  const plan = buildOutgoingPlan(
    [
      { name: 'photo.bin', size: file0.length, type: 'application/octet-stream' },
      { name: 'empty.txt', size: 0, type: 'text/plain' },
    ],
    1024
  );
  assert.equal(plan.descriptors[0].totalChunks, 3);
  assert.equal(plan.descriptors[1].totalChunks, 0);

  const rx = new UnifiedFileReceiver('tr-1', plan.descriptors);
  // Incomplete fails verification
  assert.equal(rx.verifyFile(0).ok, false);
  assert.equal(rx.verifyAllAndBuild().ok, false);

  const c0 = file0.subarray(0, 1024);
  const c1 = file0.subarray(1024, 2048);
  const c2 = file0.subarray(2048, 2500);

  // Out-of-order + duplicate + out-of-bounds
  assert.equal(rx.addChunk(0, 2, c2), true);
  assert.equal(rx.addChunk(0, 0, c0), true);
  assert.equal(rx.addChunk(0, 2, c2), false);
  assert.equal(rx.addChunk(0, 5, c0), false);
  assert.deepEqual(rx.getFileMissing(0), [1]);

  assert.equal(rx.addChunk(0, 1, c1), true);
  assert.equal(rx.isFileComplete(0), true);
  assert.equal(rx.isFileComplete(1), true);

  // Wrong SHA-256 rejected
  rx.setExpectedFileSha256(0, '0'.repeat(64));
  assert.equal(rx.verifyFile(0).ok, false);
  assert.equal(rx.verifyAllAndBuild().ok, false);

  // Correct SHA-256 passes
  rx.setExpectedFileSha256(0, hash0);
  rx.setExpectedFileSha256(1, hashEmpty);
  const verified = rx.verifyAllAndBuild();
  assert.equal(verified.ok, true);
  assert.equal(verified.verifiedBytes, 2500);
  assert.equal(verified.files.length, 2);
});

test('fileTransferEngine: sender never completes without receiver transfer-ack and supports resume', () => {
  let state = createSenderTransferState('tr-9', 4);
  state = applySenderProtocolEvent(state, { kind: 'chunk-sent', sentChunks: 4 });
  state = applySenderProtocolEvent(state, { kind: 'all-chunks-sent' });
  assert.equal(state.status, 'verifying');
  assert.equal(state.receivedTransferAck, false);

  // Receiver rejects corrupted transfer
  const failed = applySenderProtocolEvent(state, {
    kind: 'protocol',
    msg: {
      type: 'transfer-ack',
      transferId: 'tr-9',
      ok: false,
      verifiedBytes: 0,
      files: [{ fileIndex: 0, ok: false, size: 0, sha256: '' }],
      error: 'SHA-256 mismatch',
    },
  });
  assert.equal(failed.status, 'error');

  // Receiver confirms valid transfer
  const completed = applySenderProtocolEvent(state, {
    kind: 'protocol',
    msg: {
      type: 'transfer-ack',
      transferId: 'tr-9',
      ok: true,
      verifiedBytes: 4096,
      files: [{ fileIndex: 0, ok: true, size: 4096, sha256: 'a'.repeat(64) }],
    },
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.verifiedBytes, 4096);

  // Resume skips already acked chunks and honors missing list
  const remaining = computeRemainingChunkIndices(5, new Set([0, 2]), {
    fileIndex: 0,
    receivedCount: 2,
    missing: [1, 3, 4],
    complete: false,
  });
  assert.deepEqual(remaining, [1, 3, 4]);
  assert.deepEqual(
    computeRemainingChunkIndices(5, new Set(), {
      fileIndex: 0,
      receivedCount: 5,
      missing: [],
      complete: true,
    }),
    []
  );
});

test('diagnostics: RollingRtt and SequenceGapTracker track RTT, stale frames, and gaps', () => {
  const rtt = new RollingRtt(3);
  rtt.add(20);
  rtt.add(40);
  rtt.add(60);
  assert.equal(rtt.getLast(), 60);
  assert.equal(rtt.getAverage(), 40);
  rtt.add(100); // evicts 20 -> [40, 60, 100]
  assert.equal(rtt.getAverage(), 67);

  const tracker = new SequenceGapTracker();
  assert.deepEqual(tracker.record(10, 1000), { accept: true, gap: 0 });
  assert.deepEqual(tracker.record(9, 950, 1000), { accept: false, gap: 0 }); // stale seq
  assert.deepEqual(tracker.record(13, 1300, 1000), { accept: true, gap: 2 }); // skipped 11, 12
  assert.equal(tracker.getSkipped(), 2);
  assert.equal(tracker.getStale(), 1);
});

test('network config: parseIceServersResponse handles Metered bare array, Cloudflare object, and filters port 53', () => {
  // Metered Open Relay bare array format
  const metered = parseIceServersResponse([
    { urls: 'stun:stun.relay.metered.ca:80' },
    { urls: 'turn:global.relay.metered.ca:443?transport=tcp', username: 'u', credential: 'p' },
    { urls: 'http://invalid.example.com' },
  ]);
  assert.equal(metered.servers.length, 2);
  assert.equal(metered.ttlSeconds, 300);

  // Cloudflare Realtime object format with port 53 entries to strip
  const cf = parseIceServersResponse({
    ttl: 600,
    iceServers: [
      { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:53?transport=udp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'cf-user',
        credential: 'cf-cred',
      },
    ],
  });
  assert.equal(cf.ttlSeconds, 600);
  assert.equal(cf.servers.length, 2);
  assert.deepEqual(cf.servers[0].urls, ['stun:stun.cloudflare.com:3478']);
  assert.deepEqual(cf.servers[1].urls, [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turns:turn.cloudflare.com:443?transport=tcp',
  ]);

  // Empty / invalid response falls back safely
  assert.deepEqual(parseIceServersResponse(null), { servers: [], ttlSeconds: 300 });
});

test('hub: a connect invite opens transfer, but never overrides explicit navigation', () => {
  const invite = '?connect=ABC123';
  assert.equal(resolveHubRoute('', invite).tab, 'p2p');
  assert.equal(resolveHubRoute('#p2p', invite).tab, 'p2p');
  assert.equal(resolveHubRoute('#games', invite).tab, 'games');
  assert.equal(resolveHubRoute('#qr', invite).tab, 'qr');
  assert.equal(resolveHubRoute('#game/tanks-in-maze', invite).builtInGame, 'tanks-in-maze');
  assert.deepEqual(resolveHubRoute('#game/pong?room=ABC234', invite), { tab: 'games', builtInGame: 'pong' });
  assert.equal(resolveHubRoute('#game/pong-other', '').builtInGame, null);
});

test('qr: HTTP scheme is case-insensitive without altering the rest of the URL', () => {
  const fields: QrPayloadFields = {
    text: '', url: '', wifiSsid: '', wifiPassword: '', wifiEncryption: 'WPA',
    wifiHidden: false, emailAddress: '', emailSubject: '', emailBody: '',
  };
  for (const url of ['HTTPS://example.com/AbC', 'hTtP://example.com/X?q=Yes']) {
    assert.equal(buildQrPayload('url', { ...fields, url }).payload, url);
  }
});

test('qr: oversized previews have an actionable error and no exportable SVG; valid input recovers', async () => {
  const options: PreviewRequest = {
    payload: '', errorCorrectionLevel: 'H', margin: 2, color: { dark: '#000000', light: '#ffffff' },
  };
  for (const payload of ['x'.repeat(2000), '1'.repeat(7090)]) {
    const overflow = await renderQrPreview({ ...options, payload });
    assert.match(overflow.error, /Слишком много данных/);
    assert.equal(overflow.svg, '');
  }
  const valid = await renderQrPreview({ ...options, payload: 'коротко' });
  assert.equal(valid.error, '');
  assert.match(valid.svg, /<svg/);
});
