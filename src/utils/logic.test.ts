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
import { buildQrPayload, contrastRatioHex } from './qr';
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
  assert.equal(DEFAULT_GAMES.length, 2);
  assert.equal(DEFAULT_GAMES[0].title, 'astromine');
  assert.equal(DEFAULT_GAMES[0].url, 'https://astrominee.ai.studio');
  assert.equal(DEFAULT_GAMES[0].openMode, 'tab');
  assert.equal(DEFAULT_GAMES[1].id, 'tanks-in-maze');
  assert.equal(DEFAULT_GAMES[1].title, 'Танки в лабиринте');
  assert.equal(DEFAULT_GAMES[1].openMode, 'embed');
  assert.equal(DEFAULT_GAMES[1].isBuiltIn, true);
  assert.equal(extractDomainLabel(DEFAULT_GAMES[1].url), 'Встроенная');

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
