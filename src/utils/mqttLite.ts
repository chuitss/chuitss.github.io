// Minimal MQTT v3.1.1 binary packet encoder & decoder for browser WebSocket transport.
// Zero external dependencies; works cleanly in Vite & Node test environments.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeUtf8String(str: string): Uint8Array<ArrayBuffer> {
  const bytes = encoder.encode(str);
  const out = new Uint8Array(new ArrayBuffer(2 + bytes.length));
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

export function encodeRemainingLength(length: number): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [];
  let x = length;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte = encodedByte | 128;
    bytes.push(encodedByte);
  } while (x > 0);
  return new Uint8Array(bytes);
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function encodeConnect(clientId: string, keepAliveSec = 30): Uint8Array<ArrayBuffer> {
  const protocolName = encodeUtf8String('MQTT');
  const protocolLevel = new Uint8Array([0x04]); // MQTT 3.1.1
  const connectFlags = new Uint8Array([0x02]); // Clean session
  const keepAlive = new Uint8Array([
    (keepAliveSec >> 8) & 0xff,
    keepAliveSec & 0xff,
  ]);
  const payload = encodeUtf8String(clientId);
  const body = concatBytes(
    protocolName,
    protocolLevel,
    connectFlags,
    keepAlive,
    payload
  );
  const remLen = encodeRemainingLength(body.length);
  return concatBytes(new Uint8Array([0x10]), remLen, body);
}

export function encodeSubscribe(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeUtf8String(topic);
  const qos = new Uint8Array([0x00]);
  const body = concatBytes(pid, topicBytes, qos);
  const remLen = encodeRemainingLength(body.length);
  return concatBytes(new Uint8Array([0x82]), remLen, body);
}

export function encodeUnsubscribe(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeUtf8String(topic);
  const body = concatBytes(pid, topicBytes);
  const remLen = encodeRemainingLength(body.length);
  return concatBytes(new Uint8Array([0xa2]), remLen, body);
}

export function encodePublish(topic: string, payloadStr: string): Uint8Array<ArrayBuffer> {
  const topicBytes = encodeUtf8String(topic);
  const payloadBytes = encoder.encode(payloadStr);
  const body = concatBytes(topicBytes, payloadBytes);
  const remLen = encodeRemainingLength(body.length);
  return concatBytes(new Uint8Array([0x30]), remLen, body);
}

export function encodePingreq(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xc0, 0x00]);
}

export type MqttDecodedPacket =
  | { type: 'CONNACK'; returnCode: number }
  | { type: 'PUBLISH'; topic: string; payload: string }
  | { type: 'SUBACK'; packetId: number; returnCode?: number }
  | { type: 'PINGRESP' }
  | { type: 'OTHER'; packetType: number };

export function decodeMqttPackets(buffer: Uint8Array<ArrayBuffer>): {
  packets: MqttDecodedPacket[];
  rest: Uint8Array<ArrayBuffer>;
} {
  const packets: MqttDecodedPacket[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) break;

    const firstByte = buffer[offset];
    const packetType = (firstByte >> 4) & 0x0f;
    const flags = firstByte & 0x0f;

    let multiplier = 1;
    let remLength = 0;
    let lenBytes = 0;
    let incomplete = false;

    while (true) {
      if (offset + 1 + lenBytes >= buffer.length) {
        incomplete = true;
        break;
      }
      const encodedByte = buffer[offset + 1 + lenBytes];
      remLength += (encodedByte & 127) * multiplier;
      lenBytes++;
      if ((encodedByte & 128) === 0) break;
      if (lenBytes >= 4) {
        // Malformed varint
        return { packets, rest: new Uint8Array(0) };
      }
      multiplier *= 128;
    }

    if (incomplete) break;

    const headerLen = 1 + lenBytes;
    const totalLen = headerLen + remLength;
    if (offset + totalLen > buffer.length) break;

    const body = buffer.slice(offset + headerLen, offset + totalLen);

    if (packetType === 2 && body.length >= 2) {
      packets.push({ type: 'CONNACK', returnCode: body[1] });
    } else if (packetType === 3 && body.length >= 2) {
      const topicLen = (body[0] << 8) | body[1];
      let pos = 2 + topicLen;
      if (pos <= body.length) {
        const topic = decoder.decode(body.slice(2, pos));
        const qos = (flags >> 1) & 0x03;
        if (qos > 0) pos += 2; // Skip packet ID if QoS 1/2
        if (pos <= body.length) {
          const payload = decoder.decode(body.slice(pos));
          packets.push({ type: 'PUBLISH', topic, payload });
        }
      }
    } else if (packetType === 9 && body.length >= 2) {
      packets.push({
        type: 'SUBACK',
        packetId: (body[0] << 8) | body[1],
        returnCode: body.length >= 3 ? body[2] : 0,
      });
    } else if (packetType === 13) {
      packets.push({ type: 'PINGRESP' });
    } else {
      packets.push({ type: 'OTHER', packetType });
    }

    offset += totalLen;
  }

  return {
    packets,
    rest: buffer.slice(offset),
  };
}
