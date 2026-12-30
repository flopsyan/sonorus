import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { at, film, move, song } from './library.js';

const { default: db } = await import('../src/db.js');
const { runScan } = await import('../src/lib/scanner.js');

const user = Number(
  db.prepare("INSERT INTO users (username, pass_hash, pass_salt) VALUES ('t', 'x', 'x')").run().lastInsertRowid
);
const video = (rel) =>
  db.prepare('SELECT v.*, t.title, t.year, t.tmdb_id, t.meta_at FROM videos v JOIN video_titles t ON t.id = v.title_id WHERE v.path = ?').get(rel);
const watch = (id, position) =>
  db.prepare('INSERT INTO video_progress (user_id, video_id, position) VALUES (?, ?, ?)').run(user, id, position);
const position = (id) => db.prepare('SELECT position FROM video_progress WHERE video_id = ?').get(id)?.position;
async function scan() {
  const state = await runScan();
  assert.deepEqual([state.error, state.failed], ['', 0]);
}

test('a renamed film keeps its place and is looked up again', async () => {
  song('music/A/One.flac');
  film('videos/movies/Dune (1984)/Dune (1984).mp4', { tone: 300 });
  film('videos/movies/Other (2000)/Other (2000).mp4', { tone: 310 });
  await scan();
  const before = video('Dune (1984)/Dune (1984).mp4');
  watch(before.id, 42);
  db.prepare("UPDATE video_titles SET tmdb_id = 841, meta_at = 'then', poster = 't-x.jpg' WHERE id = ?").run(before.title_id);

  move('videos/movies/Dune (1984)/Dune (1984).mp4', 'videos/movies/Dune (2021)/Dune (2021).mp4');
  fs.rmdirSync(at('videos/movies/Dune (1984)'));
  await scan();

  const after = video('Dune (2021)/Dune (2021).mp4');
  assert.deepEqual([after.id, after.title_id], [before.id, before.title_id]);
  assert.deepEqual([after.year, after.tmdb_id, after.meta_at], [2021, null, '']);
  assert.equal(position(after.id), 42);
  assert.equal(db.prepare('SELECT poster FROM video_titles WHERE id = ?').get(after.title_id).poster, '');
});

test('a film matched by hand stays matched', async () => {
  const { title_id: id } = video('Other (2000)/Other (2000).mp4');
  db.prepare('UPDATE video_titles SET tmdb_id = 5, tmdb_locked = 1 WHERE id = ?').run(id);
  move('videos/movies/Other (2000)', 'videos/movies/Another (2000)');
  await scan();
  const after = video('Another (2000)/Other (2000).mp4');
  assert.deepEqual([after.title_id, after.title, after.tmdb_id], [id, 'Another', 5]);
});

test('a renamed series keeps every episode, a renumbered one loses only its text', async () => {
  for (const n of [1, 2, 3]) film(`videos/shows/Arcer (2009)/Season 01/0${n} - Folge ${n}.mp4`, { tone: 400 + n * 10 });
  await scan();
  const ids = [1, 2, 3].map((n) => video(`Arcer (2009)/Season 01/0${n} - Folge ${n}.mp4`).id);
  const { title_id: title } = video('Arcer (2009)/Season 01/01 - Folge 1.mp4');
  ids.forEach((id, i) => watch(id, 10 + i));
  db.prepare("UPDATE videos SET overview = 'text' WHERE title_id = ?").run(title);

  move('videos/shows/Arcer (2009)', 'videos/shows/Archer (2009)');
  move('videos/shows/Archer (2009)/Season 01/03 - Folge 3.mp4', 'videos/shows/Archer (2009)/Season 02/01 - Folge 3.mp4');
  await scan();

  const now = ['Season 01/01 - Folge 1', 'Season 01/02 - Folge 2', 'Season 02/01 - Folge 3'].map((f) => video(`Archer (2009)/${f}.mp4`));
  assert.deepEqual(now.map((v) => [v.id, v.title_id, v.title]), ids.map((id) => [id, title, 'Archer']));
  assert.deepEqual(now.map((v) => position(v.id)), [10, 11, 12]);
  assert.deepEqual(now.map((v) => [v.season, v.episode, v.overview]), [[1, 1, 'text'], [1, 2, 'text'], [2, 1, '']]);
});

test('one episode moved to another series takes only itself along', async () => {
  film('videos/shows/Lost (2004)/Season 01/01 - Pilot.mp4', { tone: 500 });
  await scan();
  const { id, title_id: from } = video('Archer (2009)/Season 01/02 - Folge 2.mp4');
  move('videos/shows/Archer (2009)/Season 01/02 - Folge 2.mp4', 'videos/shows/Lost (2004)/Season 01/02 - Folge 2.mp4');
  await scan();
  const after = video('Lost (2004)/Season 01/02 - Folge 2.mp4');
  assert.deepEqual([after.id, after.title, position(after.id)], [id, 'Lost', 11]);
  assert.equal(video('Archer (2009)/Season 01/01 - Folge 1.mp4').title_id, from);
});

test('a renamed e-book keeps how far it was read, its author shared with an audiobook', async () => {
  fs.mkdirSync(at('ebooks/Eco/Die Rose'), { recursive: true });
  fs.writeFileSync(at('ebooks/Eco/Die Rose/Die Rose.epub'), 'not opened by this test');
  const stat = fs.statSync(at('ebooks/Eco/Die Rose/Die Rose.epub'));
  song('audiobooks/Eco/Baudolino/01.flac', { tone: 600 });
  const author = Number(db.prepare("INSERT INTO authors (name, cover) VALUES ('Eco', 'eco.jpg')").run().lastInsertRowid);
  const book = Number(
    db.prepare('INSERT INTO ebooks (author_id, title, path, size, mtime) VALUES (?, ?, ?, ?, ?)')
      .run(author, 'Die Rose', at('ebooks/Eco/Die Rose/Die Rose.epub'), stat.size, Math.floor(stat.mtimeMs)).lastInsertRowid
  );
  db.prepare('INSERT INTO ebook_progress (user_id, ebook_id, doc) VALUES (?, ?, 7)').run(user, book);
  await scan();
  const row = () => ({ ...db.prepare('SELECT e.id, e.title, e.path, a.name, a.cover FROM ebooks e JOIN authors a ON a.id = e.author_id').get() });

  // The audiobook stays under the old name, so the author cannot be renamed under it.
  move('ebooks/Eco', 'ebooks/Umberto Eco');
  await scan();
  assert.deepEqual(row(), { id: book, title: 'Die Rose', path: at('ebooks/Umberto Eco/Die Rose/Die Rose.epub'), name: 'Umberto Eco', cover: '' });

  move('audiobooks/Eco', 'audiobooks/Umberto Eco');
  move('ebooks/Umberto Eco/Die Rose', 'ebooks/Umberto Eco/Der Name der Rose');
  await scan();
  assert.equal(row().id, book);
  assert.equal(row().title, 'Der Name der Rose');
  assert.equal(db.prepare('SELECT doc FROM ebook_progress WHERE ebook_id = ?').get(book).doc, 7);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ebooks').get().c, 1);
});
