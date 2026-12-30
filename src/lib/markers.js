// Where an episode's intro runs and where its credits begin. Chapter marks say it where a file
// has them; otherwise the intro is the stretch of sound neighbouring episodes share (chromaprint,
// `fpcalc`), and the credits are the black picture or the shared music that runs to the end.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import db, { showRoot } from '../db.js';
import { readChapters } from './chapters.js';
import { ffmpegBin, run } from './media.js';
import { isFfmpegReady } from './transcode.js';

const fpcalcBin = process.env.FPCALC_PATH || 'fpcalc';

// Bumped when the search changes, which looks at every episode once more.
const VERSION = 1;

const HEAD = 600; // seconds from the start an intro is looked for in
const TAIL = 360; // and from the end for the credits
const INTRO = { min: 10, max: 150 };
const CREDITS_MIN = 15;
// Studio logos after the credits, which are neither black nor the same music.
const LOGOS = 20;

// --- Chapters ----------------------------------------------------------------

const INTRO_TITLE = /^(intro|opening|main titles?|title sequence|vorspann)\b(?!.*\bend\b)/i;
const CREDITS_TITLE = /^((end|closing) )?credits\b|^(end titles?|outro|abspann)\b/i;

export function fromChapters(chapters, duration) {
  const at = chapters.findIndex((c) => INTRO_TITLE.test(c.title));
  const end = at >= 0 ? chapters[at + 1]?.start : undefined;
  const length = end - chapters[at]?.start;
  // The last of them: "Credits" can also name the opening ones.
  const credits = chapters.filter((c) => CREDITS_TITLE.test(c.title)).pop()?.start;
  return {
    intro: length >= 5 && length <= 180 ? { start: chapters[at].start, end } : null,
    credits: credits > duration / 2 && duration - credits > 3 ? credits : null,
  };
}

// --- Sound -------------------------------------------------------------------

/** Seconds one value of a fingerprint stands for. */
const STEP = 4096 / 3 / 11025;
// Bits of 32 two values may differ by and still be the same sound after another encode.
const NEAR = 8;

function bits(n) {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * The longest stretch two fingerprints share, in seconds, as `{ a, b, length }`. Only offsets at
 * which equal values line up are looked at: trying all of them takes seconds per pair.
 */
export function sharedStretch(a, b) {
  const places = new Map();
  b.forEach((value, i) => {
    const list = places.get(value);
    if (list) list.push(i);
    else places.set(value, [i]);
  });
  const votes = new Map();
  a.forEach((value, i) => {
    const list = places.get(value);
    // A value all over the place is silence, and silence matches silence.
    if (!list || list.length > 50) return;
    for (const j of list) votes.set(i - j, (votes.get(i - j) || 0) + 1);
  });
  const offsets = [...votes].sort((x, y) => y[1] - x[1]).slice(0, 30).map(([offset]) => offset);

  let best = { a: 0, b: 0, length: 0 };
  for (const offset of offsets) {
    const from = Math.max(0, offset);
    const to = Math.min(a.length, b.length + offset);
    let start = -1;
    let last = -1;
    for (let i = from; i <= to; i += 1) {
      const same =
        i < to && bits(a[i] ^ b[i - offset]) <= NEAR && !(a[i] === a[i - 1] && a[i] === a[i + 1]);
      if (same) {
        if (start < 0) start = i;
        last = i;
      } else if (start >= 0 && (i === to || i - last > 8)) {
        // Up to a second may differ: a voice over the music, a cut in one of the two.
        const length = last - start + 1;
        if (length > best.length) best = { a: start, b: start - offset, length };
        start = -1;
      }
    }
  }
  return { a: best.a * STEP, b: best.b * STEP, length: best.length * STEP };
}

function lowPriority(child) {
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
  } catch {
    // Not allowed here, or already over.
  }
}

/** The fingerprint of a stretch of a file, empty when it has no sound there. */
function fingerprint(file, from, length) {
  return new Promise((resolve) => {
    const sound = spawn(ffmpegBin, [
      '-nostdin', '-v', 'error', '-threads', '1', '-ss', String(from), '-t', String(length), '-i', file,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '11025', '-f', 's16le', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const print = spawn(fpcalcBin, [
      '-raw', '-length', String(length), '-format', 's16le', '-rate', '11025', '-channels', '1', '-',
    ], { stdio: ['pipe', 'pipe', 'ignore'] });
    lowPriority(sound);
    let out = '';
    const done = () => {
      const values = /FINGERPRINT=([\d,]+)/.exec(out);
      resolve(values ? Uint32Array.from(values[1].split(','), Number) : new Uint32Array(0));
    };
    sound.on('error', done);
    print.on('error', done);
    // fpcalc stops reading once it has its length.
    print.stdin.on('error', () => {});
    sound.stdout.pipe(print.stdin);
    print.stdout.on('data', (chunk) => {
      out += chunk;
    });
    print.on('close', done);
  });
}

// --- Picture -----------------------------------------------------------------

/** Start of the last run of black key frames `[time, percent black]` that reaches the end. */
export function blackCredits(frames, duration) {
  let i = frames.length - 1;
  while (i >= 0 && frames[i][1] < 85 && duration - frames[i][0] < LOGOS) i -= 1;
  let start = null;
  for (let missed = 0; i >= 0 && missed < 2; i -= 1) {
    if (frames[i][1] >= 85) {
      start = frames[i][0];
      missed = 0;
    } else missed += 1;
  }
  return start !== null && duration - start >= CREDITS_MIN ? start : null;
}

// Key frames only: a tenth of the work, and a card may come up a few seconds late.
function blackFrames(file, from) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegBin, [
      '-nostdin', '-hide_banner', '-threads', '1', '-skip_frame', 'nokey', '-ss', String(from), '-copyts',
      '-i', file, '-map', '0:v:0', '-an', '-sn',
      '-vf', 'scale=320:-2,blackframe=amount=0:threshold=24', '-f', 'null', '-',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    lowPriority(child);
    let text = '';
    child.stderr.on('data', (chunk) => {
      text += chunk;
    });
    child.on('error', () => resolve([]));
    child.on('close', () =>
      resolve([...text.matchAll(/pblack:(\d+).*?\bt:([\d.]+)/g)].map((m) => [Number(m[2]), Number(m[1])])));
  });
}

// --- The library -------------------------------------------------------------

const selectSeasons = db.prepare(`
  SELECT v.title_id AS title, v.season FROM videos v JOIN video_titles t ON t.id = v.title_id
   WHERE t.kind = 'show' AND v.season > 0 GROUP BY v.title_id, v.season ORDER BY v.title_id, v.season`);
const selectEpisodes = db.prepare(`
  SELECT id, path, duration, size, mtime, markers_key FROM videos
   WHERE title_id = ? AND season = ? ORDER BY episode, path`);
const store = db.prepare(`
  UPDATE videos SET intro_start = @introStart, intro_end = @introEnd, credits_start = @credits, markers_key = @key
   WHERE id = @id`);

async function hasFpcalc() {
  return run(fpcalcBin, ['-version']).then(() => true, () => false);
}

async function look(episode, others, prints) {
  const { file, duration } = episode;
  const found = fromChapters(await readChapters(file), duration);
  let { intro, credits } = found;
  if (duration < 300) return { intro, credits };

  const near = others.slice(0, 3);
  if (!intro) {
    const mine = await prints.head(episode);
    for (const other of near) {
      const { a, length } = sharedStretch(mine, await prints.head(other));
      if (length >= INTRO.min && length <= INTRO.max && length > (intro ? intro.end - intro.start : 0)) {
        intro = { start: a, end: a + length };
      }
    }
  }
  if (credits === null) {
    const from = duration - TAIL;
    credits = blackCredits(await blackFrames(file, from), duration);
    const mine = await prints.tail(episode);
    for (const other of near.slice(0, 2)) {
      const { a, length } = sharedStretch(mine, await prints.tail(other));
      const start = from + a;
      if (length >= CREDITS_MIN && duration - (start + length) < LOGOS) credits = Math.min(credits ?? start, start);
    }
  }
  return { intro, credits };
}

const readable = (file) => fsp.access(file).then(() => true, () => false);

let running = false;

/** Looks at every episode that is new or changed. Runs in the background, one at a time. */
export async function findMarkers() {
  if (running || !isFfmpegReady()) return;
  running = true;
  try {
    const sound = await hasFpcalc();
    if (!sound) console.warn('Sonorus: fpcalc is missing, so intros are only known from chapter marks.');
    const root = showRoot();
    for (const { title, season } of selectSeasons.all()) {
      const episodes = selectEpisodes.all(title, season).map((e) => ({ ...e, file: path.join(root, e.path) }));
      // How many neighbours there are counts: the first episode of a season has none yet.
      const keyOf = (e) => `${VERSION}:${Number(sound)}:${Math.min(episodes.length, 4)}:${e.size}:${e.mtime}`;
      const cache = new Map();
      const print = (part, e, from, length) => {
        const key = `${part}${e.id}`;
        if (!cache.has(key)) cache.set(key, sound ? fingerprint(e.file, from, length) : Promise.resolve(new Uint32Array(0)));
        return cache.get(key);
      };
      const prints = {
        head: (e) => print('head', e, 0, Math.min(HEAD, Math.round(e.duration / 2))),
        tail: (e) => print('tail', e, Math.max(0, e.duration - TAIL), TAIL),
      };
      for (const [i, episode] of episodes.entries()) {
        const key = keyOf(episode);
        if (episode.markers_key === key) continue;
        // A share that is gone must not mark the rest as looked at.
        if (!(await readable(episode.file))) return;
        const others = episodes
          .map((e, j) => [Math.abs(i - j), e])
          .filter(([distance]) => distance)
          .sort((x, y) => x[0] - y[0])
          .map(([, e]) => e);
        const { intro, credits } = await look(episode, others, prints);
        store.run({
          id: episode.id, key, introStart: intro?.start ?? null, introEnd: intro?.end ?? null, credits,
        });
      }
    }
  } catch (err) {
    console.warn('Sonorus: looking for intros stopped:', err && err.message ? err.message : err);
  } finally {
    running = false;
  }
}
