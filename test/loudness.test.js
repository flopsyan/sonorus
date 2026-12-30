import assert from 'node:assert/strict';
import test from 'node:test';

import { at, song } from './library.js';

const { default: db } = await import('../src/db.js');
const { runScan } = await import('../src/lib/scanner.js');
const { probeFfmpeg } = await import('../src/lib/transcode.js');
const { albumLoudness, loudnessState, measureLibrary, parseSummary } = await import('../src/lib/loudness.js');
const { getTrack } = await import('../src/models/library.js');

async function settled() {
  await measureLibrary();
  while (loudnessState().running) await new Promise((done) => setTimeout(done, 20));
}

test('the summary of ebur128 is read, and silence is not a loudness', () => {
  const text = (i, p) => `I: -12.0 LUFS\nSummary:\n  Integrated loudness:\n    I:         ${i} LUFS\n  True peak:\n    Peak:       ${p} dBFS\n`;
  assert.deepEqual(parseSummary(text('-18.1', '-0.8')), { loudness: -18.1, peak: -0.8 });
  assert.deepEqual(parseSummary(text('-70.0', '-inf')), { loudness: null, peak: null });
  assert.equal(parseSummary('no summary'), null);
});

test('an album is as loud as its songs together', () => {
  assert.equal(albumLoudness([{ duration: 60, loudness: -10, peak: -1 }, { duration: 60, loudness: -10, peak: -3 }]).loudness, -10);
  const mixed = albumLoudness([{ duration: 60, loudness: -10, peak: -1 }, { duration: 60, loudness: -30, peak: -9 }]);
  assert.equal(mixed.loudness, -13);
  assert.equal(mixed.peak, -1);
  assert.deepEqual(albumLoudness([]), { loudness: null, peak: null });
});

test('the library is measured once and the clients get the numbers', async () => {
  await probeFfmpeg();
  song('music/A/B/01 - Loud.flac', { tone: 500, volume: 1, seconds: 4 });
  song('music/A/B/02 - Quiet.flac', { tone: 600, volume: 0.1, seconds: 4 });
  await runScan();
  await settled();

  const row = (file) => db.prepare('SELECT * FROM tracks WHERE path = ?').get(at(file));
  const loud = row('music/A/B/01 - Loud.flac');
  const quiet = row('music/A/B/02 - Quiet.flac');
  assert.ok(Math.abs(loud.loudness - quiet.loudness - 20) < 0.5, `${loud.loudness} / ${quiet.loudness}`);
  assert.deepEqual({ ...loudnessState() }, { running: false, total: 2, done: 2 });

  const shaped = getTrack(loud.id, 0);
  assert.equal(shaped.loudness, loud.loudness);
  assert.equal(shaped.peak, loud.peak);
  assert.ok(shaped.albumLoudness < loud.loudness && shaped.albumLoudness > quiet.loudness);
});
