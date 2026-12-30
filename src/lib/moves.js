// Follows files that were renamed or moved, so ratings, playlists and plays stay with the song.
// Runs before the scan reads anything: a row whose file is gone is matched to a file no row
// knows, first by size and mtime (a rename changes neither), then by the sound itself, which
// also finds a file that was retagged on the way.

import fsp from 'node:fs/promises';
import path from 'node:path';

import db from '../db.js';
import { audioKey } from './audiokey.js';
import { PROFILES, pathFor } from './transcode.js';

const selectKnown = db.prepare(
  `SELECT id, path, size, mtime, lossless, audio_key, artist_id, album_id, audiobook_id, missing_at
     FROM tracks`
);
const setPath = db.prepare("UPDATE tracks SET path = ?, missing_at = '' WHERE id = ?");

const stampOf = (stat) => `${stat.size}:${Math.floor(stat.mtimeMs)}`;

async function inBatches(list, size, work) {
  for (let i = 0; i < list.length; i += size) await Promise.all(list.slice(i, i + size).map(work));
}

// Only a key held by exactly one of each side is a match: two copies of the same recording
// would otherwise swap their ratings.
function matchBy(fresh, gone, keyOf) {
  const slots = new Map();
  const put = (side, item) => {
    const key = keyOf(item);
    if (!key) return;
    const slot = slots.get(`${item.root}|${key}`) || { fresh: [], gone: [] };
    slot[side].push(item);
    slots.set(`${item.root}|${key}`, slot);
  };
  for (const item of fresh) put('fresh', item);
  for (const item of gone) put('gone', item);
  const pairs = [];
  for (const slot of slots.values()) {
    if (slot.fresh.length === 1 && slot.gone.length === 1) pairs.push([slot.fresh[0], slot.gone[0]]);
  }
  return pairs;
}

const artistByName = db.prepare('SELECT id FROM artists WHERE name = ?');
const addArtist = db.prepare('INSERT INTO artists (name) VALUES (?)');
const renameArtist = db.prepare('UPDATE artists SET name = ? WHERE id = ?');
const albumByName = db.prepare('SELECT id FROM albums WHERE title = ? AND artist_id IS ?');
const renameAlbum = db.prepare('UPDATE albums SET title = ?, artist_id = ? WHERE id = ?');
const authorByName = db.prepare('SELECT id FROM authors WHERE name = ?');
const addAuthor = db.prepare('INSERT INTO authors (name) VALUES (?)');
const renameAuthor = db.prepare('UPDATE authors SET name = ? WHERE id = ?');
const bookKind = db.prepare('SELECT kind FROM audiobooks WHERE id = ?');
const bookAuthor = db.prepare('SELECT author_id FROM audiobooks WHERE id = ?');
const bookByName = db.prepare(
  'SELECT id FROM audiobooks WHERE title = ? AND author_id IS ? AND kind = ?'
);
const renameBook = db.prepare('UPDATE audiobooks SET title = ?, author_id = ? WHERE id = ?');
const selectEbooks = db.prepare('SELECT id, path, size, mtime, author_id FROM ebooks');
const ebookByName = db.prepare('SELECT id FROM ebooks WHERE title = ? AND author_id IS ?');
const moveEbook = db.prepare('UPDATE ebooks SET path = ?, title = ?, author_id = ? WHERE id = ?');

// Parents of which every remaining file went to one and the same new place, as [id, place].
function wholeGroups(moves, staying, idOf, placeOf) {
  const target = new Map();
  for (const move of moves) {
    const id = idOf(move.row);
    if (!id) continue;
    const place = JSON.stringify(placeOf(move));
    if (!target.has(id)) target.set(id, place);
    else if (target.get(id) !== place) target.set(id, null);
  }
  for (const row of staying) target.delete(idOf(row));
  return [...target].filter(([, place]) => place).map(([id, place]) => [id, JSON.parse(place)]);
}

const idByName = (select, insert, name) =>
  select.get(name)?.id ?? Number(insert.run(name).lastInsertRowid);

// Picture, favourites, hand-set genres and dates sit on the artist, album and book rows, so a
// renamed folder renames its row. One that already exists under the new name is left alone.
const apply = db.transaction((moves, staying, ebooks, { describeFile, describeBook, describeEbook }) => {
  for (const { row, to } of moves) setPath.run(to, row.id);

  const songs = moves.filter((m) => m.row.artist_id);
  for (const [id, name] of wholeGroups(songs, staying, (r) => r.artist_id, (m) => describeFile(m.to).artist)) {
    const taken = artistByName.get(name);
    if (!taken || taken.id === id) renameArtist.run(name, id);
  }
  const albumPlace = (move) => {
    const { artist, album } = describeFile(move.to);
    return { artist, album };
  };
  for (const [id, place] of wholeGroups(songs, staying, (r) => r.album_id, albumPlace)) {
    if (!place.album) continue;
    const artist = idByName(artistByName, addArtist, place.artist);
    if (!albumByName.get(place.album, artist)) renameAlbum.run(place.album, artist, id);
  }

  // Authors are shared between audiobooks and e-books, so both have a say in a renamed one.
  const parts = moves.filter((m) => m.row.audiobook_id);
  const authorOf = (row) =>
    row.audiobook_id ? bookAuthor.get(row.audiobook_id)?.author_id : row.author_id;
  const authorPlace = ({ row, to }) => (row.audiobook_id ? describeBook(to) : describeEbook(to)).author;
  const written = wholeGroups(
    [...parts, ...ebooks.moves], [...staying, ...ebooks.staying], authorOf, authorPlace
  );
  for (const [id, name] of written) {
    const taken = authorByName.get(name);
    if (!taken || taken.id === id) renameAuthor.run(name, id);
  }
  const bookPlace = (move) => {
    const { author, book } = describeBook(move.to);
    return { author, book };
  };
  for (const [id, place] of wholeGroups(parts, staying, (r) => r.audiobook_id, bookPlace)) {
    const author = idByName(authorByName, addAuthor, place.author);
    if (!bookByName.get(place.book, author, bookKind.get(id).kind)) renameBook.run(place.book, author, id);
  }
  for (const { row, to } of ebooks.moves) {
    const place = describeEbook(to);
    const author = idByName(authorByName, addAuthor, place.author);
    const taken = ebookByName.get(place.title, author);
    if (!taken || taken.id === row.id) moveEbook.run(to, place.title, author, row.id);
  }
});

const rowStamp = (row) => `${row.size}:${row.mtime}`;
const stampFiles = (list) =>
  inBatches(list, 16, async (item) => {
    item.stamp = await fsp.stat(item.file).then(stampOf, () => '');
  });

// E-books are keyed by title and author, and only a rename without other changes is followed.
async function ebookMoves(files, unreadable) {
  const known = selectEbooks.all();
  const walked = new Set(files);
  const paths = new Set(known.map((row) => row.path));
  const isGone = (row) => !walked.has(row.path) && !unreadable.some((dir) => row.path.startsWith(dir));
  const fresh = files.filter((file) => !paths.has(file)).map((file) => ({ file }));
  const gone = known.filter(isGone).map((row) => ({ row }));
  if (!fresh.length || !gone.length) return { moves: [], staying: known };
  await stampFiles(fresh);
  const pairs = matchBy(fresh, gone, (item) => (item.row ? rowStamp(item.row) : item.stamp));
  return {
    moves: pairs.map(([item, { row }]) => ({ row, to: item.file })),
    staying: known.filter((row) => !isGone(row)),
  };
}

/**
 * [roots] is what the walk found, as `{ root, files }`, [books] the EPUBs. Answers the new paths
 * of the files that moved: size and mtime still match there, so the scan has to be told to read
 * them again.
 */
export async function followMoves(roots, books, unreadable, describe) {
  const known = selectKnown.all();
  const paths = new Set(known.map((row) => row.path));
  const walked = new Set(roots.flatMap(({ files }) => files));
  const rootOf = (file) => roots.find(({ root }) => file.startsWith(`${root}/`))?.root;

  const fresh = roots.flatMap(({ root, files }) =>
    files.filter((file) => !paths.has(file)).map((file) => ({ root, file })));
  const isGone = (row) => !walked.has(row.path) && !unreadable.some((dir) => row.path.startsWith(dir));
  const gone = known.filter(isGone).map((row) => ({ root: rootOf(row.path), row }));

  const pairs = [];
  if (fresh.length && gone.length) {
    await stampFiles(fresh);
    pairs.push(...matchBy(fresh, gone, (item) => (item.row ? rowStamp(item.row) : item.stamp)));

    const done = new Set(pairs.flat());
    const left = gone.filter((item) => !done.has(item) && item.row.audio_key);
    if (left.length) {
      const open = fresh.filter((item) => !done.has(item));
      await inBatches(open, 8, async (item) => {
        item.key = await audioKey(item.file).catch(() => null);
      });
      pairs.push(...matchBy(open, left, (item) => (item.row ? item.row.audio_key : item.key)));
    }
  }
  const ebooks = await ebookMoves(books, unreadable);
  if (!pairs.length && !ebooks.moves.length) return new Set();

  const moves = pairs.map(([item, { row }]) => ({ row, to: item.file, same: item.stamp === rowStamp(row) }));
  apply(moves, known.filter((row) => !row.missing_at && !isGone(row)), ebooks, describe);

  // The small copy is named after the path, and encoding it again would be for nothing.
  for (const { row, to, same } of moves) {
    if (!same || !row.lossless) continue;
    for (const profile of Object.values(PROFILES)) {
      await fsp.rename(pathFor(row, profile), pathFor({ ...row, path: to }, profile)).catch(() => {});
    }
  }
  console.log(`Sonorus: ${moves.length + ebooks.moves.length} renamed or moved files kept their place`);
  return new Set(moves.map(({ to }) => to));
}

// --- Films and series -----------------------------------------------------------

const selectVideos = db.prepare(`
  SELECT v.id, v.title_id, v.path, v.size, v.mtime, t.kind, t.folder
    FROM videos v JOIN video_titles t ON t.id = v.title_id`);
const titleByFolder = db.prepare('SELECT id FROM video_titles WHERE kind = ? AND folder = ?');
const addTitle = db.prepare('INSERT INTO video_titles (kind, folder, title) VALUES (?, ?, ?)');
const renameTitle = db.prepare('UPDATE video_titles SET folder = ? WHERE id = ?');
const moveVideo = db.prepare('UPDATE videos SET path = ?, title_id = ? WHERE id = ?');

// The folder is what a title is known by. The scan reads name and year out of it afterwards.
const applyVideos = db.transaction((moves, staying) => {
  const folderOf = ({ to }) => to.split(path.sep)[0];
  for (const [id, folder] of wholeGroups(moves, staying, (row) => row.title_id, folderOf)) {
    const { kind } = moves.find((move) => move.row.title_id === id).row;
    if (!titleByFolder.get(kind, folder)) renameTitle.run(folder, id);
  }
  for (const move of moves) {
    const { kind } = move.row;
    const folder = folderOf(move);
    const title = titleByFolder.get(kind, folder)?.id ?? Number(addTitle.run(kind, folder, folder).lastInsertRowid);
    moveVideo.run(move.to, title, move.row.id);
  }
});

/** The same for films and episodes: what was watched and how far stays with the file. */
export async function followVideoMoves(work) {
  const known = selectVideos.all();
  const files = [
    ...work.movies.flatMap((m) => m.files.map((file) => ({ root: 'movie', file }))),
    ...work.shows.flatMap((s) => s.files.map((file) => ({ root: 'show', file }))),
  ].map((item) => ({ ...item, rel: path.relative(work.dirs[item.root], item.file) }));
  const keyOf = (kind, rel) => `${kind}|${rel}`;
  const walked = new Set(files.map((item) => keyOf(item.root, item.rel)));
  const paths = new Set(known.map((row) => keyOf(row.kind, row.path)));

  const fresh = files.filter((item) => !paths.has(keyOf(item.root, item.rel)));
  const gone = known.filter((row) => !walked.has(keyOf(row.kind, row.path))).map((row) => ({ root: row.kind, row }));
  if (!fresh.length || !gone.length) return;
  await stampFiles(fresh);
  const pairs = matchBy(fresh, gone, (item) => (item.row ? rowStamp(item.row) : item.stamp));
  if (!pairs.length) return;
  applyVideos(
    pairs.map(([item, { row }]) => ({ row, to: item.rel })),
    known.filter((row) => walked.has(keyOf(row.kind, row.path)))
  );
  console.log(`Sonorus: ${pairs.length} renamed or moved films and episodes kept their place`);
}

// --- The sound of every file ------------------------------------------------------

const selectUnkeyed = db.prepare(
  "SELECT id, path, size, mtime FROM tracks WHERE missing_at = '' AND audio_src <> size || ':' || mtime"
);
const setAudioKey = db.prepare('UPDATE tracks SET audio_key = ?, audio_src = ? WHERE id = ?');

/** Notes the sound of every file, which is what a later rename plus retag is found by. */
export async function rememberSounds() {
  await inBatches(selectUnkeyed.all(), 8, async (row) => {
    const stamp = `${row.size}:${row.mtime}`;
    try {
      setAudioKey.run((await audioKey(row.path)) || stamp, stamp, row.id);
    } catch {
      // Unreadable right now. The next scan asks again.
    }
  });
}
