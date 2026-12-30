import assert from 'node:assert/strict';
import test from 'node:test';

import './library.js';

const { default: db } = await import('../src/db.js');
const { blackCredits, fromChapters, sharedStretch } = await import('../src/lib/markers.js');
const { playerInfo } = await import('../src/models/videos.js');

const STEP = 4096 / 3 / 11025;
// Values as fingerprints have them: every one different, from a seed so a failure repeats.
function noise(length, seed) {
  let x = seed;
  return Uint32Array.from({ length }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x;
  });
}

test('chapter marks name the intro and the credits', () => {
  const list = (...names) => names.map(([start, title]) => ({ start, title }));
  assert.deepEqual(fromChapters(list([0, 'Part 01'], [60, 'Intro'], [100, 'Part 02'], [2900, 'Credits']), 3000), {
    intro: { start: 60, end: 100 }, credits: 2900,
  });
  assert.deepEqual(fromChapters(list([0, 'Scene'], [30, 'Intro start'], [75, 'Intro end']), 1300).intro, { start: 30, end: 75 });
  assert.deepEqual(fromChapters(list([40, 'Opening Credits'], [70, 'Break'], [1200, 'End Credits']), 1300), {
    intro: { start: 40, end: 70 }, credits: 1200,
  });
  assert.deepEqual(fromChapters(list([0, 'Chapter 1'], [600, 'Chapter 2']), 1300), { intro: null, credits: null });
  assert.equal(fromChapters(list([0, 'Intro'], [900, 'Part 1']), 1300).intro, null, 'far too long for an intro');
});

test('the stretch two episodes share is found wherever it sits', () => {
  const theme = noise(300, 7);
  const a = Uint32Array.of(...noise(900, 1), ...theme, ...noise(2000, 2));
  const b = Uint32Array.of(...noise(120, 3), ...theme.map((v, i) => (i % 3 ? v : v ^ 0b1011)), ...noise(2500, 4));
  const hit = sharedStretch(a, b);
  assert.ok(Math.abs(hit.a - 900 * STEP) < 1 && Math.abs(hit.b - 120 * STEP) < 1, JSON.stringify(hit));
  assert.ok(Math.abs(hit.length - 300 * STEP) < 1.5, JSON.stringify(hit));
  assert.ok(sharedStretch(noise(2000, 5), noise(2000, 6)).length < 2);
});

test('silence is not a shared intro', () => {
  const quiet = new Uint32Array(400).fill(627964279);
  const a = Uint32Array.of(...quiet, ...noise(800, 8));
  const b = Uint32Array.of(...quiet, ...noise(800, 9));
  assert.ok(sharedStretch(a, b).length < 2);
});

test('credits are the black that reaches the end, with room for a logo', () => {
  const frames = (...list) => list.map(([before, black]) => [1000 - before, black]);
  assert.equal(blackCredits(frames([90, 20], [70, 96], [50, 94], [30, 95], [10, 97]), 1000), 930);
  assert.equal(blackCredits(frames([90, 20], [70, 96], [50, 94], [25, 95], [12, 10], [4, 30]), 1000), 930);
  assert.equal(blackCredits(frames([90, 95], [70, 20], [60, 15], [40, 96], [20, 94]), 1000), 960, 'an earlier dark scene is not part of it');
  assert.equal(blackCredits(frames([90, 20], [40, 30], [5, 97]), 1000), null);
  assert.equal(blackCredits([], 1000), null);
});

test('the player hears of the credits half a minute before the end at the latest', () => {
  const title = db.prepare("INSERT INTO video_titles (kind, folder, title) VALUES ('show', 'S', 'S')").run().lastInsertRowid;
  const add = (path, credits) =>
    db.prepare('INSERT INTO videos (title_id, path, season, episode, duration, intro_start, intro_end, credits_start) VALUES (?, ?, 1, 1, 1000, 0, 40, ?)')
      .run(title, path, credits).lastInsertRowid;
  assert.equal(playerInfo(add('early', 900), 0).credits, 900);
  assert.equal(playerInfo(add('late', 985), 0).credits, 970);
  assert.equal(playerInfo(add('none', null), 0).credits, null);
  assert.deepEqual(playerInfo(add('intro', null), 0).intro, { start: 0, end: 40 });
});
