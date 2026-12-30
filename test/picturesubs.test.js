import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';

import './library.js';

const { fromHexDump, parseDvdPacket, parseSup } = await import('../src/lib/picturesubs.js');

/** Back from a PNG to its palette numbers, enough to compare. */
function pixels(png) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const at = png.indexOf('IDAT') + 4;
  const raw = zlib.inflateSync(png.subarray(at, at + png.readUInt32BE(at - 8)));
  return Array.from({ length: height }, (_, y) => [...raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1))]);
}

function segment(seconds, type, bytes) {
  const head = Buffer.alloc(13);
  head.write('PG', 0, 'latin1');
  head.writeUInt32BE(seconds * 90000, 2);
  head[10] = type;
  head.writeUInt16BE(bytes.length, 11);
  return Buffer.concat([head, Buffer.from(bytes)]);
}

test('a Blu-ray line comes out with its place, its time and its pixels', () => {
  // 4 x 2: "5 5 0 0" and "0 7 7 7", with a run of each kind.
  const rle = [0x05, 0x05, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01, 0x00, 0x83, 0x07, 0x00, 0x00];
  const screen = (objects) => [0x07, 0x80, 0x04, 0x38, 0x10, 0, 1, 0x80, 0, 0, objects.length, ...objects.flat()];
  const { canvas, cues } = parseSup(Buffer.concat([
    segment(10, 0x16, screen([[0, 1, 0, 0, 0x02, 0x00, 0x03, 0x00]])),
    segment(10, 0x14, [0, 0, 5, 235, 128, 128, 255, 7, 16, 128, 128, 128]),
    segment(10, 0x15, [0, 1, 0, 0xc0, 0, 0, rle.length + 4, 0, 4, 0, 2, ...rle]),
    segment(10, 0x80, []),
    segment(12, 0x16, screen([])),
    segment(12, 0x80, []),
  ]));
  assert.deepEqual(canvas, { w: 1920, h: 1080 });
  assert.equal(cues.length, 1);
  const { png, ...cue } = cues[0];
  assert.deepEqual(cue, { s: 10, e: 12, x: 512, y: 768, w: 4, h: 2 });
  assert.deepEqual(pixels(png), [[5, 5, 0, 0], [0, 7, 7, 7]]);
  const palette = png.indexOf('PLTE') + 4;
  assert.deepEqual([...png.subarray(palette + 15, palette + 18)], [255, 255, 255]);
  assert.equal(png[png.indexOf('tRNS') + 4 + 7], 128);
});

test('a DVD line is put together from its two fields', () => {
  // Rows: "1 1 1 2" (even field) and "3 to the end" (odd field).
  const even = [0xd6]; // 0xd = 3 x 1, 0x6 = 1 x 2
  const odd = [0x00, 0x03]; // no length: to the end of the line
  const data = Buffer.from([
    0, 0, 0, 7, ...even, ...odd,
    0, 0, 0, 31, 0x03, 0x32, 0x10, 0x04, 0xff, 0xf0, 0x05, 0x00, 0xa0, 0x0d, 0x01, 0x40, 0x15, 0x06, 0, 4, 0, 5, 0x01, 0xff,
    0, 88, 0, 31, 0x02, 0xff,
  ]);
  const { png, s, e, x, y, w, h } = parseDvdPacket(data, 100, [[0, 0, 0], [1, 1, 1], [2, 2, 2], [3, 3, 3]]);
  assert.deepEqual([s, x, y, w, h], [100, 10, 20, 4, 2]);
  assert.ok(Math.abs(e - 101) < 0.01);
  assert.deepEqual(pixels(png), [[1, 1, 1, 2], [3, 3, 3, 3]]);
});

test('the hex dump of ffprobe is read back', () => {
  assert.deepEqual([...fromHexDump('\n00000000: 0c98 0c79 00ff  ...y..\n00000010: 41  A\n')], [0x0c, 0x98, 0x0c, 0x79, 0, 0xff, 0x41]);
});
