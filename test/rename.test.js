import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { at, move, retag, song } from './library.js';

const { default: db } = await import('../src/db.js');
const { runScan } = await import('../src/lib/scanner.js');
const { rememberSounds } = await import('../src/lib/moves.js');

const user = Number(db.prepare("INSERT INTO users (username, pass_hash, pass_salt) VALUES ('t', 'x', 'x')").run().lastInsertRowid);
const track = (file) => db.prepare('SELECT * FROM tracks WHERE path = ?').get(at(file));
const stars = (id) => db.prepare('SELECT stars FROM ratings WHERE track_id = ?').get(id)?.stars;
const rate = (file, value) =>
  db.prepare('INSERT INTO ratings (user_id, track_id, stars) VALUES (?, ?, ?)').run(user, track(file).id, value);
async function scan() {
  const state = await runScan();
  assert.equal(state.error, '');
  assert.equal(state.failed, 0);
  await rememberSounds();
}

test('a renamed song keeps its row, rating and playlist place', async () => {
  song('music/Queen/Jealousi.flac', { tone: 300 });
  await scan();
  const { id } = track('music/Queen/Jealousi.flac');
  rate('music/Queen/Jealousi.flac', 5);
  const list = Number(db.prepare("INSERT INTO playlists (user_id, name) VALUES (?, 'L')").run(user).lastInsertRowid);
  db.prepare('INSERT INTO playlist_items (playlist_id, track_id) VALUES (?, ?)').run(list, id);

  move('music/Queen/Jealousi.flac', 'music/Queen/Jealousy.flac');
  await scan();

  const after = track('music/Queen/Jealousy.flac');
  assert.equal(after.id, id);
  assert.equal(after.title, 'Jealousy');
  assert.equal(after.missing_at, '');
  assert.equal(stars(id), 5);
  assert.equal(db.prepare('SELECT track_id FROM playlist_items WHERE playlist_id = ?').get(list).track_id, id);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tracks').get().c, 1);
});

test('a renamed album folder keeps everything set by hand on the album', async () => {
  song('music/Abba/Arival/01 - One.flac', { tone: 310 });
  song('music/Abba/Arival/02 - Two.flac', { tone: 320 });
  await scan();
  const { album_id: id } = track('music/Abba/Arival/01 - One.flac');
  db.prepare("UPDATE albums SET year = 1976, year_locked = 1, genres_locked = 1, cover = 'mine.jpg', cover_locked = 1 WHERE id = ?").run(id);
  db.prepare('INSERT INTO favorite_albums (user_id, item_id) VALUES (?, ?)').run(user, id);

  move('music/Abba/Arival', 'music/Abba/Arrival');
  await scan();

  const { album_id: now } = track('music/Abba/Arrival/02 - Two.flac');
  assert.equal(now, id);
  const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
  assert.deepEqual([album.title, album.year, album.cover, album.genres_locked], ['Arrival', 1976, 'mine.jpg', 1]);
  assert.ok(db.prepare('SELECT 1 FROM favorite_albums WHERE item_id = ?').get(id));
});

test('a renamed artist folder keeps the artist, its picture and its albums', async () => {
  song('music/Beatels/Help/01 - Help.flac', { tone: 330 });
  song('music/Beatels/Single.flac', { tone: 340 });
  await scan();
  const before = track('music/Beatels/Help/01 - Help.flac');
  db.prepare("UPDATE artists SET cover = 'me.jpg' WHERE id = ?").run(before.artist_id);

  move('music/Beatels', 'music/Beatles');
  await scan();

  const after = track('music/Beatles/Help/01 - Help.flac');
  assert.deepEqual([after.id, after.artist_id, after.album_id], [before.id, before.artist_id, before.album_id]);
  const artist = db.prepare('SELECT name, cover FROM artists WHERE id = ?').get(after.artist_id);
  assert.deepEqual({ ...artist }, { name: 'Beatles', cover: 'me.jpg' });
});

test('one song moved out of an album leaves the album alone', async () => {
  song('music/Cher/Believe/01 - A.flac', { tone: 350 });
  song('music/Cher/Believe/02 - B.flac', { tone: 360 });
  await scan();
  const a = track('music/Cher/Believe/01 - A.flac');
  const b = track('music/Cher/Believe/02 - B.flac');

  move('music/Cher/Believe/02 - B.flac', 'music/Cher/Other/01 - B.flac');
  await scan();

  assert.equal(track('music/Cher/Believe/01 - A.flac').album_id, a.album_id);
  const moved = track('music/Cher/Other/01 - B.flac');
  assert.equal(moved.id, b.id);
  assert.notEqual(moved.album_id, a.album_id);
  assert.equal(db.prepare('SELECT title FROM albums WHERE id = ?').get(a.album_id).title, 'Believe');
});

test('a song renamed and retagged at once is found by its sound', async () => {
  song('music/Dido/Thankyou.flac', { tone: 370, title: 'old' });
  await scan();
  rate('music/Dido/Thankyou.flac', 4);
  const { id, size } = track('music/Dido/Thankyou.flac');

  retag('music/Dido/Thankyou.flac', 'Thank You');
  move('music/Dido/Thankyou.flac', 'music/Dido/Thank You.flac');
  await scan();

  const after = track('music/Dido/Thank You.flac');
  assert.notEqual(after.size, size);
  assert.equal(after.id, id);
  assert.equal(stars(id), 4);
});

test('two copies of one recording never trade ratings', async () => {
  song('music/Eno/One/01 - Same.flac', { tone: 380 });
  fs.mkdirSync(at('music/Eno/Two'), { recursive: true });
  fs.copyFileSync(at('music/Eno/One/01 - Same.flac'), at('music/Eno/Two/01 - Same.flac'));
  await scan();
  rate('music/Eno/One/01 - Same.flac', 5);
  const { id } = track('music/Eno/One/01 - Same.flac');

  for (const album of ['One', 'Two']) {
    retag(`music/Eno/${album}/01 - Same.flac`, album);
    move(`music/Eno/${album}/01 - Same.flac`, `music/Eno/${album}/02 - Same.flac`);
  }
  await scan();

  assert.notEqual(track('music/Eno/Two/02 - Same.flac').id, id);
  assert.equal(stars(id), 5, 'the rating stays on its own row, listed as missing');
});

test('a deleted song still goes, and a new one still comes', async () => {
  song('music/Falco/Gone.flac', { tone: 390 });
  await scan();
  const { id } = track('music/Falco/Gone.flac');
  fs.rmSync(at('music/Falco/Gone.flac'));
  song('music/Falco/New.flac', { tone: 400 });
  await scan();
  assert.equal(db.prepare('SELECT 1 FROM tracks WHERE id = ?').get(id), undefined);
  assert.ok(track('music/Falco/New.flac'));
});

test('a renamed book keeps its narrator and how far it was heard', async () => {
  song('audiobooks/Eco/Die Rose/01.flac', { tone: 410 });
  await scan();
  const before = track('audiobooks/Eco/Die Rose/01.flac');
  db.prepare("UPDATE audiobooks SET narrator = 'N', narrator_locked = 1 WHERE id = ?").run(before.audiobook_id);
  db.prepare('INSERT INTO episode_progress (user_id, track_id, position) VALUES (?, ?, 2)').run(user, before.id);

  move('audiobooks/Eco/Die Rose', 'audiobooks/Umberto Eco/Der Name der Rose');
  await scan();

  const after = track('audiobooks/Umberto Eco/Der Name der Rose/01.flac');
  assert.deepEqual([after.id, after.audiobook_id], [before.id, before.audiobook_id]);
  const book = db.prepare('SELECT title, narrator FROM audiobooks WHERE id = ?').get(after.audiobook_id);
  assert.deepEqual({ ...book }, { title: 'Der Name der Rose', narrator: 'N' });
  assert.equal(db.prepare('SELECT position FROM episode_progress WHERE track_id = ?').get(after.id).position, 2);
});
