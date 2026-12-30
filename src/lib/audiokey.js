// A name for the sound in a file that survives renaming and retagging: the length of the audio
// part and a hash of its first and last 32 KB. FLAC carries an MD5 for this, but about half of
// the files in a real library have it zeroed.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const SAMPLE = 32 * 1024;

async function bytesAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** Bytes an ID3v2 tag takes at the start of the file, 0 without one. */
async function id3Length(handle) {
  const head = await bytesAt(handle, 0, 10);
  if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9];
  return 10 + size + (head[5] & 0x10 ? 10 : 0);
}

async function flacRange(handle, size) {
  let at = await id3Length(handle);
  if ((await bytesAt(handle, at, 4)).toString('latin1') !== 'fLaC') return null;
  at += 4;
  for (;;) {
    const head = await bytesAt(handle, at, 4);
    if (head.length < 4) return null;
    at += 4 + head.readUIntBE(1, 3);
    if (head[0] & 0x80) return [at, size];
  }
}

async function mp3Range(handle, size) {
  const start = await id3Length(handle);
  const tail = await bytesAt(handle, Math.max(0, size - 128), 3);
  return [start, tail.toString('latin1') === 'TAG' ? size - 128 : size];
}

async function mp4Range(handle, size) {
  for (let at = 0; at + 8 <= size; ) {
    const head = await bytesAt(handle, at, 16);
    if (head.length < 8) return null;
    let length = head.readUInt32BE(0);
    let body = 8;
    if (length === 1) {
      length = Number(head.readBigUInt64BE(8));
      body = 16;
    } else if (length === 0) length = size - at;
    if (length < body) return null;
    if (head.toString('latin1', 4, 8) === 'mdat') return [at + body, at + length];
    at += length;
  }
  return null;
}

const RANGES = { '.flac': flacRange, '.mp3': mp3Range, '.m4a': mp4Range, '.m4b': mp4Range };

/** Null for a format whose tags cannot be told from its sound. */
export async function audioKey(file) {
  const range = RANGES[path.extname(file).toLowerCase()];
  if (!range) return null;
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const found = await range(handle, size);
    if (!found || found[1] <= found[0]) return null;
    const [start, end] = found;
    const hash = crypto.createHash('sha1');
    hash.update(await bytesAt(handle, start, Math.min(SAMPLE, end - start)));
    hash.update(await bytesAt(handle, Math.max(start, end - SAMPLE), Math.min(SAMPLE, end - start)));
    return `${end - start}:${hash.digest('hex')}`;
  } finally {
    await handle.close();
  }
}
