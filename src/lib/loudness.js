// Measures how loud every file is (EBU R128), so the players can even it out. In the background
// at the lowest priority, because a first run over a large library takes hours. The files
// themselves are never touched: the numbers live on the track and album rows.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';

import db from '../db.js';
import { rememberSounds } from './moves.js';
import { isFfmpegReady, pathFor, PROFILES } from './transcode.js';

const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';

// What the filter answers for silence.
const SILENCE = -70;

// Tied to the sound rather than to the file, so a new cover or genre measures nothing again.
const OPEN = "missing_at = '' AND audio_key <> '' AND loudness_key <> audio_key";
const selectNext = db.prepare(
  `SELECT id, path, size, mtime, lossless, album_id, audio_key FROM tracks WHERE ${OPEN}
    ORDER BY podcast_id IS NOT NULL OR audiobook_id IS NOT NULL, id LIMIT 1`
);
const store = db.prepare(
  'UPDATE tracks SET loudness = @loudness, peak = @peak, loudness_key = @key WHERE id = @id'
);
const selectAlbum = db.prepare(
  "SELECT duration, loudness, peak FROM tracks WHERE album_id = ? AND missing_at = '' AND loudness IS NOT NULL"
);
const storeAlbum = db.prepare('UPDATE albums SET loudness = ?, peak = ? WHERE id = ?');

/** The last summary of ffmpeg's ebur128 filter, or null when there is none. */
export function parseSummary(text) {
  const tail = text.slice(text.lastIndexOf('Summary:'));
  const loudness = /\bI:\s+(-?[\d.]+) LUFS/.exec(tail);
  const peak = /\bPeak:\s+(-?[\d.]+|-inf) dBFS/.exec(tail);
  if (!loudness || !peak) return null;
  if (Number(loudness[1]) <= SILENCE || peak[1] === '-inf') return { loudness: null, peak: null };
  return { loudness: Number(loudness[1]), peak: Number(peak[1]) };
}

/** One number for a whole album: the mean energy of its songs, weighted by their length. */
export function albumLoudness(songs) {
  const total = songs.reduce((sum, song) => sum + song.duration, 0);
  if (!total) return { loudness: null, peak: null };
  const energy = songs.reduce((sum, song) => sum + song.duration * 10 ** (song.loudness / 10), 0);
  return {
    loudness: Math.round(100 * Math.log10(energy / total)) / 10,
    peak: Math.max(...songs.map((song) => song.peak)),
  };
}

function measure(file) {
  return new Promise((resolve, reject) => {
    const args = [
      '-nostdin', '-hide_banner', '-threads', '1', '-i', file,
      // Not `framelog=quiet`: ffmpeg 5.1, the one in the image, does not know it.
      '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-',
    ];
    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      // Not allowed here, or already over.
    }
    let text = '';
    child.stderr.on('data', (chunk) => {
      text = (text + chunk).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code === 0 ? parseSummary(text) : null));
  });
}

const readable = (file) => fsp.access(file).then(() => true, () => false);

// So many files failing one after the other is no longer the files.
const GIVE_UP = 5;
const reopen = db.prepare("UPDATE tracks SET loudness_key = '' WHERE id = ?");

let running = false;

/** Measures everything still open. Safe to call at any time; a second call while it runs is a no-op. */
export async function measureLibrary() {
  if (running || !isFfmpegReady()) return;
  running = true;
  try {
    await rememberSounds();
    let failed = [];
    for (let track = selectNext.get(); track; track = selectNext.get()) {
      // The small copy sounds the same to 0.1 LU and is a tenth of the bytes to read.
      const small = track.lossless ? pathFor(track, PROFILES.opus128) : '';
      const file = small && (await readable(small)) ? small : track.path;
      // A mount that is gone must not mark the rest of the library as measured.
      if (!(await readable(file))) break;
      const result = await measure(file);
      store.run({ ...(result || { loudness: null, peak: null }), key: track.audio_key, id: track.id });
      failed = result ? [] : [...failed, track.id];
      if (failed.length === GIVE_UP) {
        for (const id of failed) reopen.run(id);
        throw new Error(`ffmpeg failed on ${GIVE_UP} files in a row, last ${track.path}`);
      }
      if (track.album_id) {
        const album = albumLoudness(selectAlbum.all(track.album_id));
        storeAlbum.run(album.loudness, album.peak, track.album_id);
      }
    }
  } catch (err) {
    console.warn('Sonorus: measuring the loudness stopped:', err && err.message ? err.message : err);
  } finally {
    running = false;
  }
}

const countOpen = db.prepare(
  `SELECT COUNT(*) AS total, COALESCE(SUM(audio_key = '' OR loudness_key <> audio_key), 0) AS open
     FROM tracks WHERE missing_at = ''`
);

export function loudnessState() {
  const { total, open } = countOpen.get();
  return { running, total, done: total - open };
}
