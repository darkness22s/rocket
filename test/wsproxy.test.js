'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { acceptKey, encodeFrame, FrameParser, OP } = require('../src/wsProxy.js');

// Client frames are masked. This helper builds one the way a browser does.
function maskedFrame(payload, opcode = OP.BINARY) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, body]);
}

test('handshake accept key matches the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('server frames are unmasked and use the right length encoding', () => {
  for (const len of [0, 1, 125, 126, 65535, 65536]) {
    const payload = Buffer.alloc(len, 7);
    const frame = encodeFrame(payload);
    assert.equal(frame[0], 0x80 | OP.BINARY);
    assert.equal(frame[1] & 0x80, 0, 'server frames must not be masked');
    let headerLen = 2;
    if (len >= 65536) headerLen = 10;
    else if (len >= 126) headerLen = 4;
    assert.equal(frame.length, headerLen + len);
    assert.deepEqual(frame.subarray(headerLen), payload);
  }
});

test('parser unmasks client frames across arbitrary chunk boundaries', () => {
  const payload = Buffer.from('RFB 003.008\n');
  const wire = Buffer.concat([maskedFrame(payload), maskedFrame(Buffer.alloc(300, 9))]);
  const parser = new FrameParser();
  const frames = [];
  for (let i = 0; i < wire.length; i += 3) {
    frames.push(...parser.push(wire.subarray(i, i + 3)));
  }
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0].payload, payload);
  assert.equal(frames[1].payload.length, 300);
  assert.equal(frames[1].payload[0], 9);
});

test('parser handles 64-bit lengths', () => {
  const payload = Buffer.alloc(70000, 3);
  const frames = new FrameParser().push(maskedFrame(payload));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.length, 70000);
});

test('parser rejects unmasked client frames', () => {
  const unmasked = Buffer.from([0x82, 0x02, 0x41, 0x42]);
  assert.throws(() => new FrameParser().push(unmasked), /must be masked/);
});

test('ping frames are reported with their opcode', () => {
  const frames = new FrameParser().push(maskedFrame(Buffer.from('hi'), OP.PING));
  assert.equal(frames[0].opcode, OP.PING);
  assert.deepEqual(frames[0].payload, Buffer.from('hi'));
});
