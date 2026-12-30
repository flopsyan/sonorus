// Blu-ray (PGS) and DVD subtitles: every line is a picture. They are taken apart once into PNGs
// with a time and a place, so no client needs a decoder of its own.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

import { subtitleDir } from '../db.js';
import { ffmpegBin, ffprobeBin, run } from './media.js';

export const isPicture = (codec) => codec === 'hdmv_pgs_subtitle' || codec === 'dvd_subtitle';

// --- PNG ----------------------------------------------------------------------

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A palette PNG. [palette] holds [r, g, b, a] per index. */
export function png(width, height, pixels, palette) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bits
  head[9] = 3; // palette
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    pixels.copy(rows, y * (width + 1) + 1, y * width, (y + 1) * width);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('PLTE', Buffer.from(palette.flatMap(([r, g, b]) => [r, g, b]))),
    chunk('tRNS', Buffer.from(palette.map((c) => c[3]))),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- PGS ----------------------------------------------------------------------

const byte = (v) => Math.max(0, Math.min(255, Math.round(v)));

function rgb(y, cr, cb, hd) {
  const l = 1.164 * (y - 16);
  const r = cr - 128;
  const b = cb - 128;
  return hd
    ? [byte(l + 1.793 * r), byte(l - 0.213 * b - 0.533 * r), byte(l + 2.112 * b)]
    : [byte(l + 1.596 * r), byte(l - 0.392 * b - 0.813 * r), byte(l + 2.017 * b)];
}

function unpackPgs(data, width, height) {
  const out = Buffer.alloc(width * height);
  let at = 0;
  let x = 0;
  let y = 0;
  while (at < data.length && y < height) {
    let color = data[at++];
    let length = 1;
    if (!color) {
      const flags = data[at++];
      if (!flags) {
        x = 0;
        y += 1;
        continue;
      }
      length = flags & 0x3f;
      if (flags & 0x40) length = (length << 8) | data[at++];
      color = flags & 0x80 ? data[at++] : 0;
    }
    const from = y * width + x;
    out.fill(color, from, Math.min(from + length, (y + 1) * width));
    x += length;
  }
  return out;
}

/** Pictures out of a .sup stream: `{ canvas, cues: [{ s, e, x, y, w, h, png }] }`. */
export function parseSup(buffer) {
  let canvas = null;
  let palettes = new Map();
  let objects = new Map();
  let screen = null; // what the current display set asks for
  let shown = []; // cues still waiting for their end
  const cues = [];

  const finish = (time) => {
    for (const cue of shown) if (time > cue.s) cues.push({ ...cue, e: time });
    shown = [];
  };

  for (let at = 0; at + 13 <= buffer.length && buffer.toString('latin1', at, at + 2) === 'PG'; ) {
    const time = buffer.readUInt32BE(at + 2) / 90000;
    const type = buffer[at + 10];
    const size = buffer.readUInt16BE(at + 11);
    const data = buffer.subarray(at + 13, at + 13 + size);
    at += 13 + size;

    if (type === 0x16) {
      canvas ??= { w: data.readUInt16BE(0), h: data.readUInt16BE(2) };
      if (data[7] & 0x80) {
        palettes = new Map();
        objects = new Map();
      }
      screen = { time, palette: data[9], places: [] };
      for (let i = 0, p = 11; i < data[10]; i += 1) {
        screen.places.push({ id: data.readUInt16BE(p), x: data.readUInt16BE(p + 4), y: data.readUInt16BE(p + 6) });
        p += data[p + 3] & 0x80 ? 16 : 8;
      }
    } else if (type === 0x14) {
      const palette = palettes.get(data[0]) || Array.from({ length: 256 }, () => [0, 0, 0, 0]);
      for (let p = 2; p + 5 <= data.length; p += 5) {
        palette[data[p]] = [...rgb(data[p + 1], data[p + 2], data[p + 3], canvas && canvas.h > 576), data[p + 4]];
      }
      palettes.set(data[0], palette);
    } else if (type === 0x15) {
      const id = data.readUInt16BE(0);
      if (data[3] & 0x80) {
        objects.set(id, { w: data.readUInt16BE(7), h: data.readUInt16BE(9), parts: [data.subarray(11)] });
      } else objects.get(id)?.parts.push(data.subarray(4));
    } else if (type === 0x80 && screen) {
      finish(screen.time);
      const palette = palettes.get(screen.palette);
      for (const place of palette ? screen.places : []) {
        const object = objects.get(place.id);
        if (!object || !object.w || !object.h) continue;
        object.pixels ??= unpackPgs(Buffer.concat(object.parts), object.w, object.h);
        shown.push({
          s: screen.time, x: place.x, y: place.y, w: object.w, h: object.h,
          png: png(object.w, object.h, object.pixels, palette),
        });
      }
      screen = null;
    }
  }
  // A line nothing ends is given a few seconds.
  if (shown.length) finish(shown[0].s + 5);
  return { canvas: canvas || { w: 1920, h: 1080 }, cues };
}

// --- DVD ----------------------------------------------------------------------

function unpackDvd(data, offsets, width, height) {
  const out = Buffer.alloc(width * height);
  for (const field of [0, 1]) {
    let at = offsets[field] * 2;
    const nibble = () => {
      const value = data[at >> 1] || 0;
      at += 1;
      return at & 1 ? value >> 4 : value & 15;
    };
    for (let y = field; y < height; y += 2) {
      for (let x = 0; x < width; ) {
        let code = nibble();
        for (let limit = 4; code < limit && limit <= 64; limit *= 4) code = (code << 4) | nibble();
        // No length: this colour to the end of the line.
        const length = code >> 2 || width - x;
        out.fill(code & 3, y * width + x, y * width + Math.min(width, x + length));
        x += length;
      }
      if (at & 1) at += 1;
    }
  }
  return out;
}

/** One DVD packet: null when it draws nothing. [colors] are the sixteen of the disc. */
export function parseDvdPacket(data, time, colors) {
  const cue = { s: time, e: null };
  let index = [0, 0, 0, 0];
  let alpha = [0, 0, 0, 0];
  let offsets = null;
  // Four values packed high to low, the last one belongs to colour 0.
  const nibbles = (p) => [data[p + 1] & 15, data[p + 1] >> 4, data[p] & 15, data[p] >> 4];

  for (let at = data.readUInt16BE(2), last = -1; at !== last && at + 4 <= data.length; ) {
    const when = time + (data.readUInt16BE(at) * 1024) / 90000;
    last = at;
    let p = at + 4;
    at = data.readUInt16BE(at + 2);
    for (let command = data[p++]; command !== 0xff && p <= data.length; command = data[p++]) {
      if (command === 0x00 || command === 0x01) cue.s = when;
      else if (command === 0x02) cue.e = when;
      else if (command === 0x03) {
        index = nibbles(p);
        p += 2;
      } else if (command === 0x04) {
        alpha = nibbles(p);
        p += 2;
      } else if (command === 0x05) {
        cue.x = (data[p] << 4) | (data[p + 1] >> 4);
        cue.w = (((data[p + 1] & 15) << 8) | data[p + 2]) - cue.x + 1;
        cue.y = (data[p + 3] << 4) | (data[p + 4] >> 4);
        cue.h = (((data[p + 4] & 15) << 8) | data[p + 5]) - cue.y + 1;
        p += 6;
      } else if (command === 0x06) {
        offsets = [data.readUInt16BE(p), data.readUInt16BE(p + 2)];
        p += 4;
      } else break;
    }
  }
  if (!offsets || !(cue.w > 0) || !(cue.h > 0) || !alpha.some(Boolean)) return null;
  const palette = index.map((i, n) => [...(colors[i] || [255, 255, 255]), alpha[n] * 17]);
  return { ...cue, png: png(cue.w, cue.h, unpackDvd(data, offsets, cue.w, cue.h), palette) };
}

/** ffprobe prints binary as a hex dump: "00000000: 0c98 0c79 ...  text". */
export function fromHexDump(text) {
  return Buffer.from(
    text.split('\n').map((line) => (/^[0-9a-f]+: ([0-9a-f ]+?)(?:  |$)/.exec(line)?.[1] || '').replaceAll(' ', '')).join(''),
    'hex'
  );
}

export function parseDvd(probe) {
  const stream = probe.streams[0];
  const header = fromHexDump(stream.extradata || '').toString('latin1');
  const colors = (/palette:\s*([0-9a-f, ]+)/i.exec(header)?.[1] || '')
    .split(',')
    .map((hex) => parseInt(hex.trim(), 16))
    .filter(Number.isFinite)
    .map((c) => [c >> 16, (c >> 8) & 255, c & 255]);
  const cues = [];
  for (const packet of probe.packets || []) {
    const time = Number(packet.pts_time);
    const data = fromHexDump(packet.data || '');
    if (!Number.isFinite(time) || data.length < 4) continue;
    const cue = parseDvdPacket(data, time, colors);
    if (cue) cues.push({ ...cue, e: cue.e ?? time + (Number(packet.duration_time) || 5) });
  }
  // A line without an end of its own stays until the next one at most.
  cues.forEach((cue, i) => {
    if (cues[i + 1] && cue.e > cues[i + 1].s) cue.e = cues[i + 1].s;
  });
  return { canvas: { w: stream.width || 720, h: stream.height || 576 }, cues };
}

// --- Out of the file ------------------------------------------------------------

const TIMEOUT = 30 * 60_000;

async function read(file, sub, scratch) {
  if (sub.codec === 'dvd_subtitle') {
    const text = await run(
      ffprobeBin,
      ['-v', 'error', '-select_streams', String(sub.index), '-show_packets', '-show_streams', '-show_data', '-of', 'json', file],
      { timeout: TIMEOUT, maxOutput: 256 * 1024 * 1024 }
    );
    return parseDvd(JSON.parse(text));
  }
  try {
    await run(
      ffmpegBin,
      ['-nostdin', '-v', 'error', '-y', '-i', file, '-map', `0:${sub.index}`, '-c', 'copy', '-f', 'sup', scratch],
      { timeout: TIMEOUT }
    );
    return parseSup(await fsp.readFile(scratch));
  } finally {
    await fsp.rm(scratch, { force: true });
  }
}

const working = new Map();
const failed = new Set();
const baseOf = (video, index) => path.join(subtitleDir, `v${video.id}-s${index}-${video.mtime}`);

/**
 * The pictures of one track as `{ canvas, cues: [{ s, e, x, y, w, h, i }] }`, `i` being the number
 * [pictureOf] takes. Null while the file is still being read, which takes minutes for a large
 * film: the player asks again.
 */
export async function pictureCues(video, file, sub) {
  const base = baseOf(video, sub.index);
  if (fs.existsSync(`${base}.json`)) {
    const { canvas, cues } = JSON.parse(await fsp.readFile(`${base}.json`, 'utf8'));
    return { canvas, cues: cues.map(({ from, to, ...cue }, i) => ({ ...cue, i })) };
  }
  if (failed.has(base)) return { canvas: { w: 1920, h: 1080 }, cues: [] };
  if (!working.has(base)) {
    const job = read(file, sub, `${base}.sup`)
      .then(async ({ canvas, cues }) => {
        let at = 0;
        const list = cues.map(({ png: image, ...cue }) => {
          const from = at;
          at += image.length;
          return { ...cue, from, to: at };
        });
        await fsp.writeFile(`${base}.pics`, Buffer.concat(cues.map((cue) => cue.png)));
        await fsp.writeFile(`${base}.json`, JSON.stringify({ canvas, cues: list }));
      })
      .catch((err) => {
        failed.add(base);
        console.warn(`Sonorus: subtitle ${sub.index} of video ${video.id}:`, err.message);
      })
      .finally(() => working.delete(base));
    working.set(base, job);
  }
  return null;
}

// The list of the track last asked for: a player fetches its pictures one after the other.
let open = { base: '', cues: [] };

export async function pictureOf(video, index, number) {
  const base = baseOf(video, index);
  if (open.base !== base) {
    try {
      open = { base, cues: JSON.parse(await fsp.readFile(`${base}.json`, 'utf8')).cues };
    } catch {
      return null;
    }
  }
  const cue = open.cues[number];
  if (!cue) return null;
  const handle = await fsp.open(`${base}.pics`, 'r');
  try {
    const image = Buffer.alloc(cue.to - cue.from);
    await handle.read(image, 0, image.length, cue.from);
    return image;
  } finally {
    await handle.close();
  }
}
