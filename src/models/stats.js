// Listening statistics for one account. The time covers all six libraries (see byKind); the top
// lists and the Songs / Interpreten / Alben counts stay music. Rankings go by seconds listened,
// not plays started: a twenty-minute suite heard twice outweighs a short song heard five times.

import db from '../db.js';
// A cycle (library.js imports PLAY_COUNTED from here); safe while both sides only read the other
// inside functions.
import { ARTIST_COVER, PRESENT_MUSIC, genreCovers, libraryStats, mosaicCovers } from './library.js';

// Rows from before the player reported its time have seconds = 0; the track length stands in,
// since a counted play ran most of the way. Applied once, in the slicing below.
const RAW_SECONDS = 'CASE WHEN p.seconds > 0 THEN p.seconds ELSE COALESCE(t.duration, 0) END';

// A skip still adds its time; it counts as a play after 30 s, or a third of a shorter track.
// Rows with 0 seconds predate the reporting and were only written once they counted.
const COUNT_AFTER = 30;
export const PLAY_COUNTED = `(p.seconds = 0 OR p.seconds >= CASE WHEN t.duration > 0 AND t.duration < ${COUNT_AFTER}
  THEN t.duration / 3 ELSE ${COUNT_AFTER} END)`;

// The same for films and episodes, scaled up to five minutes.
const VIDEO_COUNT_AFTER = 300;
const VIDEO_COUNTED = `vp.seconds >= CASE WHEN v.duration > 0 AND v.duration < ${VIDEO_COUNT_AFTER}
  THEN v.duration / 3 ELSE ${VIDEO_COUNT_AFTER} END`;

// The end of the hour a moment lies in, and how much of that hour is left.
const HOUR_END = (c) => `datetime(strftime('%Y-%m-%d %H:00:00', ${c}), '+1 hour')`;
const LEFT_IN_HOUR = (c) => `(strftime('%s', ${HOUR_END(c)}) - strftime('%s', ${c}))`;

/**
 * Every play, cut at the hours it crosses, so a long play fills each hourly bar it ran in.
 * Converted out of UTC here only, into server time, so the listener's location cannot move a play.
 * A play across a DST switch is off by an hour, accepted over UTC math that breaks half-hour zones.
 */
// video_plays rows get a negative id, so they never count as the same play as a track's.
// `track` / `video` narrow the two halves before the recursion (one period, one item, or ' AND 0'
// to leave a half out); with 9600 plays the full expansion is ungefähr 50 ms per query.
const slices = (track = '', video = '') => `
WITH RECURSIVE source(id, user_id, track_id, video_id, counted, at, remaining) AS (
  SELECT p.id, p.user_id, p.track_id, NULL, ${PLAY_COUNTED},
         datetime(p.played_at, 'localtime'),
         ${RAW_SECONDS}
    FROM plays p
    JOIN tracks t ON t.id = p.track_id
   WHERE p.user_id = @userId${track}
  UNION ALL
  SELECT -vp.id, vp.user_id, NULL, vp.video_id, ${VIDEO_COUNTED},
         datetime(vp.played_at, 'localtime'), vp.seconds
    FROM video_plays vp
    JOIN videos v ON v.id = vp.video_id
   WHERE vp.user_id = @userId AND vp.seconds > 0${video}
),
slice(id, user_id, track_id, video_id, counted, at, remaining) AS (
  SELECT id, user_id, track_id, video_id, counted, at, remaining FROM source
  UNION ALL
  SELECT id, user_id, track_id, video_id, counted, ${HOUR_END('at')}, remaining - ${LEFT_IN_HOUR('at')}
    FROM slice
   WHERE remaining > ${LEFT_IN_HOUR('at')}
),
sliced AS (
  SELECT id, user_id, track_id, video_id, counted, at AS played_at,
         MIN(remaining, ${LEFT_IN_HOUR('at')}) AS seconds
    FROM slice
)`;
const WITH_SLICES = slices();

// What a query counts and what it adds up. A slice is a piece of a play, so the
// plays have to be counted by their id - counting rows would make one long
// evening's listening look like three.
const SECONDS = 'p.seconds';
const PLAYS = 'COUNT(DISTINCT CASE WHEN p.counted THEN p.id END)';

// FROM_ALL counts all six libraries and is what "Spielzeit" means. FROM is music only, for the
// top lists and counts, where one 70-minute episode would outweigh a dozen songs.
const FROM_ALL = `
  FROM sliced p
  LEFT JOIN tracks t ON t.id = p.track_id
  LEFT JOIN audiobooks b ON b.id = t.audiobook_id
  LEFT JOIN videos v ON v.id = p.video_id
  LEFT JOIN video_titles vt ON vt.id = v.title_id
`;

const FROM = `
  FROM sliced p
  JOIN tracks t ON t.id = p.track_id AND t.podcast_id IS NULL AND t.audiobook_id IS NULL
`;

// Which of the six libraries a play belongs to, as one CASE so a play can neither be counted
// twice nor fall between them. Book parts and radio plays differ only by audiobooks.kind.
const KIND = `
  CASE WHEN p.video_id IS NOT NULL THEN (CASE WHEN vt.kind = 'movie' THEN 'movie' ELSE 'show' END)
       WHEN t.podcast_id IS NOT NULL  THEN 'podcast'
       WHEN b.kind = 'drama'          THEN 'drama'
       WHEN t.audiobook_id IS NOT NULL THEN 'book'
       ELSE 'music' END
`;

// A COUNT DISTINCT that only ever counts music. Songs, Interpreten and Alben
// are music words - a podcast episode has no interpret and a book has no album
// - so those three stay music however wide the time standing next to them is.
const musicOnly = (column) =>
  `COUNT(DISTINCT CASE WHEN p.track_id IS NOT NULL AND t.podcast_id IS NULL AND t.audiobook_id IS NULL THEN ${column} END)`;

// `key` both groups a play into a period and selects it ("key = @period"), so the two cannot
// disagree; `inner` breaks a period down for the chart. Functions of a column, so the same rule
// can name the current period from 'now'.
const RANGES = {
  day: {
    key: (c) => `strftime('%Y-%m-%d', ${c})`,
    inner: (c) => `strftime('%H', ${c})`,
  },
  // The Monday of that week: forward to Sunday, then back six days.
  week: {
    key: (c) => `date(${c}, 'weekday 0', '-6 days')`,
    inner: (c) => `strftime('%Y-%m-%d', ${c})`,
  },
  month: {
    key: (c) => `strftime('%Y-%m', ${c})`,
    inner: (c) => `strftime('%Y-%m-%d', ${c})`,
  },
  year: {
    key: (c) => `strftime('%Y', ${c})`,
    inner: (c) => `strftime('%Y-%m', ${c})`,
  },
  all: {
    key: null,
    inner: (c) => `strftime('%Y', ${c})`,
  },
};

export const DEFAULT_RANGE = 'day';

// Bound as a parameter either way; the shape check only keeps a typed URL from quietly showing
// an empty period.
const KEY_SHAPE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

// Account and period live in the same WHERE, so no query on this page can forget one of them.
// The bindings travel with the clause because a named parameter left unbound throws.
function scope(userId, range, period) {
  const { key } = RANGES[range];
  if (!key || !period) return { where: 'p.user_id = @userId', params: { userId } };
  return {
    where: `p.user_id = @userId AND ${key('p.played_at')} = @period`,
    params: { userId, period },
  };
}

// The period of "now" (where the navigator starts) or of the first play (how far back it may
// step). `when` is already server-local time.
const NOW = "datetime('now', 'localtime')";

function periodKey(range, when) {
  const { key } = RANGES[range];
  if (!key || !when) return '';
  if (when === NOW) return db.prepare(`SELECT ${key(NOW)} AS key`).get().key || '';
  return db.prepare(`SELECT ${key('@when')} AS key`).get({ when }).key || '';
}

function periodTotals(userId, range, period) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      `${WITH_SLICES} SELECT ${PLAYS} AS plays, ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds,
              ${musicOnly('t.id')} AS tracks,
              ${musicOnly('t.artist_id')} AS artists,
              ${musicOnly('t.album_id')} AS albums ${FROM_ALL}
        WHERE ${where}`
    )
    .get(params);
}

// Every kind comes back, zeroes included: "Podcasts 0:00" tells the reader podcasts are
// counted, a missing row tells them nothing.
const KINDS = ['music', 'podcast', 'book', 'drama', 'movie', 'show'];

function byKind(userId, range, period) {
  const { where, params } = scope(userId, range, period);
  const rows = db
    .prepare(
      // GROUP BY 1, not GROUP BY kind: the bare name resolves to the joined audiobooks.kind
      // column rather than the alias, which collapsed the libraries and filed music as "podcast".
      `${WITH_SLICES} SELECT ${KIND} AS kind, ${PLAYS} AS plays,
              ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds ${FROM_ALL}
        WHERE ${where}
        GROUP BY 1`
    )
    .all(params);

  const out = { total: { plays: 0, seconds: 0 } };
  for (const kind of KINDS) out[kind] = { plays: 0, seconds: 0 };
  for (const row of rows) {
    if (!out[row.kind]) continue;
    out[row.kind] = { plays: row.plays, seconds: row.seconds };
    out.total.plays += row.plays;
    out.total.seconds += row.seconds;
  }
  return out;
}

// Only slots with plays come back; the client fills the quiet ones, because it knows how long
// a period is and the query does not.
function chart(userId, range, period) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      `${WITH_SLICES} SELECT ${RANGES[range].inner('p.played_at')} AS key,
              ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds ${FROM_ALL}
        WHERE ${where}
        GROUP BY key
        ORDER BY key ASC`
    )
    .all(params);
}

function topTracks(userId, range, period, limit) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      // The interpret of the song, which on a compilation is not the folder it
      // lies in. The top *artists* below deliberately keep grouping by the
      // folder: the album belongs to "Various", and that is what was listened to.
      `${WITH_SLICES} SELECT t.id, t.title, COALESCE(NULLIF(t.track_artist, ''), ar.name) AS artist,
              al.title AS album,
              t.album_id AS albumId, t.artist_id AS artistId,
              COALESCE(NULLIF(al.cover, ''), t.cover) AS cover,
              ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds ${FROM}
         LEFT JOIN artists ar ON ar.id = t.artist_id
         LEFT JOIN albums  al ON al.id = t.album_id
        WHERE ${where}
        GROUP BY t.id
        ORDER BY seconds DESC, plays DESC
        LIMIT @limit`
    )
    .all({ ...params, limit })
    .map((r) => ({ ...r, cover: r.cover ? `/covers/${r.cover}` : null }));
}

function topArtists(userId, range, period, limit) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      `${WITH_SLICES} SELECT ar.id, ar.name AS title, ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds,
              COUNT(DISTINCT t.id) AS tracks,
              ${ARTIST_COVER} AS cover, ar.cover AS ownCover ${FROM}
         JOIN artists ar ON ar.id = t.artist_id
        WHERE ${where}
        GROUP BY ar.id
        ORDER BY seconds DESC, plays DESC
        LIMIT @limit`
    )
    .all({ ...params, limit })
    .map(({ ownCover, ...r }) => ({
      ...r,
      cover: r.cover ? `/covers/${r.cover}` : null,
      covers: mosaicCovers({ id: r.id, name: r.title, ownCover }),
    }));
}

function topAlbums(userId, range, period, limit) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      `${WITH_SLICES} SELECT al.id, al.title, ar.name AS artist, al.cover,
              ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds ${FROM}
         JOIN albums al ON al.id = t.album_id
         LEFT JOIN artists ar ON ar.id = al.artist_id
        WHERE ${where}
        GROUP BY al.id
        ORDER BY seconds DESC, plays DESC
        LIMIT @limit`
    )
    .all({ ...params, limit })
    .map((r) => ({ ...r, cover: r.cover ? `/covers/${r.cover}` : null }));
}

// One list for the three spoken libraries, ranked by show or book rather than by file: a top
// list of parts would name the same book forty times.
function topSpoken(userId, range, period, limit) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      `${WITH_SLICES} SELECT 'podcast' AS kind, pc.id AS id, pc.name AS title, '' AS artist,
              pc.cover AS cover, ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds
         FROM sliced p
         JOIN tracks t ON t.id = p.track_id
         JOIN podcasts pc ON pc.id = t.podcast_id
        WHERE ${where}
        GROUP BY pc.id
        UNION ALL
       SELECT b.kind, b.id, b.title, COALESCE(au.name, ''),
              b.cover, ${PLAYS}, ROUND(SUM(${SECONDS}))
         FROM sliced p
         JOIN tracks t ON t.id = p.track_id
         JOIN audiobooks b ON b.id = t.audiobook_id
         LEFT JOIN authors au ON au.id = b.author_id
        WHERE ${where}
        GROUP BY b.id
        ORDER BY seconds DESC, plays DESC
        LIMIT @limit`
    )
    .all({ ...params, limit })
    .map((r) => ({ ...r, cover: r.cover ? `/covers/${r.cover}` : null }));
}

// Films and series, ranked as a whole: a series is one thing, not its episodes.
function topVideos(userId, range, period, limit) {
  const { where, params } = scope(userId, range, period);
  return db
    .prepare(
      `${WITH_SLICES} SELECT vt.kind, vt.id, vt.title, vt.poster AS cover,
              ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds
         FROM sliced p
         JOIN videos v ON v.id = p.video_id
         JOIN video_titles vt ON vt.id = v.title_id
        WHERE ${where}
        GROUP BY vt.id
        ORDER BY seconds DESC, plays DESC
        LIMIT @limit`
    )
    .all({ ...params, limit })
    .map((r) => ({ ...r, cover: r.cover ? `/video-art/${r.cover}` : null }));
}

/**
 * Everything the statistics page shows, for one account. The server's clock decides which hour,
 * day and year a play belongs to, so the history reads the same from every device.
 */
export function listeningStats(userId, options = {}) {
  const range = RANGES[options.range] ? options.range : DEFAULT_RANGE;
  const top = Math.max(1, Math.min(50, Math.round(Number(options.top) || 10)));

  const totals = db
    .prepare(
      `${WITH_SLICES} SELECT ${PLAYS} AS plays, ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds,
              MIN(p.played_at) AS firstPlay, MAX(p.played_at) AS lastPlay,
              ${musicOnly('t.id')} AS tracks,
              ${musicOnly('t.artist_id')} AS artists,
              ${musicOnly('t.album_id')} AS albums,
              COUNT(DISTINCT date(p.played_at)) AS activeDays ${FROM_ALL}
        WHERE p.user_id = @userId`
    )
    .get({ userId });

  // The two ends the navigator may not step past: the period the first play
  // falls into, and the one that is running right now.
  const current = periodKey(range, NOW);
  const first = periodKey(range, totals.firstPlay);
  const asked = String(options.period || '');
  const period = KEY_SHAPE.test(asked) ? asked : current;

  // Averages run over the whole time since the first play, not only over the
  // days something was played - "pro Tag" should include the quiet ones.
  const days = totals.firstPlay
    ? Math.max(
        1,
        db
          .prepare(
            `SELECT CAST(julianday(date(${NOW})) - julianday(date(@first)) AS INTEGER) + 1 AS d`
          )
          .get({ first: totals.firstPlay }).d
      )
    : 1;

  // The day the most was listened to. Measured like everything else here.
  const bestDay = db
    .prepare(
      `${WITH_SLICES} SELECT date(p.played_at) AS day, ${PLAYS} AS plays,
              ROUND(SUM(${SECONDS})) AS seconds ${FROM_ALL}
        WHERE p.user_id = @userId
        GROUP BY day
        ORDER BY seconds DESC
        LIMIT 1`
    )
    .get({ userId }) || null;

  return {
    totals: { ...totals, days, bestDay },
    // Divided by time that has really passed: a "pro Jahr" after two days would be a guess.
    average: {
      day: totals.seconds / days,
      activeDay: totals.activeDays ? totals.seconds / totals.activeDays : 0,
      play: totals.plays ? totals.seconds / totals.plays : 0,
      playsPerDay: totals.plays / days,
    },
    // The client steps from `key` to its neighbours itself and stops at `first` / `current`, so
    // greying out an arrow needs no round trip.
    period: {
      range,
      key: period,
      first,
      current,
      totals: periodTotals(userId, range, period),
      // The same period, split by the library it was listened to in.
      kinds: byKind(userId, range, period),
    },
    chart: chart(userId, range, period),
    top: {
      tracks: topTracks(userId, range, period, top),
      artists: topArtists(userId, range, period, top),
      albums: topAlbums(userId, range, period, top),
      spoken: topSpoken(userId, range, period, top),
      videos: topVideos(userId, range, period, top),
    },
  };
}

// --- The statistics page since 2026-12: overview, endless lists, one item, habits ---------------
// `/api/stats` above stays for app builds from before; everything below answers one part of the
// page at a time, so a list can be paged without recounting the rest.

// What the overview and the habits count. The values come from this list only, so they are
// written into the SQL rather than bound. The lists ignore it: each list is one medium.
const MEDIA = { music: ['music'], spoken: ['podcast', 'book', 'drama'], video: ['movie', 'show'] };

export function parseMedia(value) {
  const picked = String(value || '').split(',').filter((m) => MEDIA[m]);
  return picked.length ? [...new Set(picked)] : Object.keys(MEDIA);
}

const mediaClause = (media) => {
  const kinds = media.flatMap((m) => MEDIA[m]);
  return kinds.length === KINDS.length ? '' : ` AND (${KIND}) IN (${kinds.map((k) => `'${k}'`).join(', ')})`;
};

const pad = (n) => String(n).padStart(2, '0');
const dayStamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const keyDate = (key) => {
  const [y, m = 1, d = 1] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
};

// The local span of a period, starting a day early: a play is clamped to a day, so nothing that
// reaches into the period starts before that. Only a pre-filter; `scope` still decides.
function windowOf(range, key) {
  if (range === 'all' || !key) return null;
  const start = keyDate(key);
  const y = start.getFullYear(), m = start.getMonth(), d = start.getDate();
  const end = { day: new Date(y, m, d + 1), week: new Date(y, m, d + 7), month: new Date(y, m + 1, 1), year: new Date(y + 1, 0, 1) }[range];
  return { from: `${dayStamp(new Date(y, m, d - 1))} 00:00:00`, to: `${dayStamp(end)} 00:00:00` };
}
const IN_WINDOW = (c) => ` AND datetime(${c}, 'localtime') >= @from AND datetime(${c}, 'localtime') < @to`;

function firstPlayAt(userId) {
  return db
    .prepare(
      `SELECT MIN(at) AS at FROM (
         SELECT MIN(datetime(played_at, 'localtime')) AS at FROM plays WHERE user_id = @userId
         UNION ALL
         SELECT MIN(datetime(played_at, 'localtime')) FROM video_plays WHERE user_id = @userId AND seconds > 0)`
    )
    .get({ userId }).at;
}

// Which period is asked for, and the two ends the navigator may not step past.
function periodOf(userId, options) {
  const range = RANGES[options.range] ? options.range : DEFAULT_RANGE;
  const firstPlay = firstPlayAt(userId) || null;
  const current = periodKey(range, NOW);
  const asked = String(options.period || '');
  const key = range === 'all' ? '' : KEY_SHAPE.test(asked) ? asked : current;
  return { range, key, first: periodKey(range, firstPlay), current, firstPlay };
}

// The slicing, the WHERE and its bindings for one period, built together so they cannot disagree.
function periodQuery(userId, period, half = {}) {
  const { where, params } = scope(userId, period.range, period.key);
  const window = windowOf(period.range, period.key);
  return {
    with: slices(
      (window ? IN_WINDOW('p.played_at') : '') + (half.track || ''),
      (window ? IN_WINDOW('vp.played_at') : '') + (half.video || '')
    ),
    where,
    params: window ? { ...params, ...window } : params,
  };
}

const MUSIC_JOIN = 'JOIN tracks t ON t.id = p.track_id AND t.podcast_id IS NULL AND t.audiobook_id IS NULL';
const MUSIC_TRACK = ' AND t.podcast_id IS NULL AND t.audiobook_id IS NULL';
const NO_TRACKS = { track: ' AND 0' };
const NO_VIDEOS = { video: ' AND 0' };

// One entry per list: the joins that turn a play into a row, the row's fields, and how to narrow
// the slicing to one item's plays. Built on first use: ARTIST_COVER comes from library.js, which
// imports this module, so it is not there yet while this file loads.
let listSpecs;
function listSpec(name) {
  listSpecs ??= {
    tracks: {
      joins: `${MUSIC_JOIN} LEFT JOIN artists ar ON ar.id = t.artist_id LEFT JOIN albums al ON al.id = t.album_id`,
      id: 't.id',
      fields: `t.id AS id, t.title AS title, COALESCE(NULLIF(t.track_artist, ''), ar.name) AS sub,
               t.album_id AS albumId, t.artist_id AS artistId, COALESCE(NULLIF(al.cover, ''), t.cover) AS cover`,
      meta: `SELECT t.id AS id, t.title AS title, COALESCE(NULLIF(t.track_artist, ''), ar.name) AS sub,
                    t.album_id AS albumId, t.artist_id AS artistId, COALESCE(NULLIF(al.cover, ''), t.cover) AS cover
               FROM tracks t LEFT JOIN artists ar ON ar.id = t.artist_id LEFT JOIN albums al ON al.id = t.album_id
              WHERE t.id = @id`,
      half: NO_VIDEOS,
      narrow: { track: ' AND t.id = @id', ...NO_VIDEOS },
    },
    artists: {
      joins: `${MUSIC_JOIN} JOIN artists ar ON ar.id = t.artist_id`,
      id: 'ar.id',
      fields: `ar.id AS id, ar.name AS title, NULL AS sub, COUNT(DISTINCT t.id) AS tracks,
               ${ARTIST_COVER} AS cover, ar.cover AS ownCover`,
      meta: `SELECT ar.id AS id, ar.name AS title, NULL AS sub, ${ARTIST_COVER} AS cover, ar.cover AS ownCover
               FROM artists ar WHERE ar.id = @id`,
      half: NO_VIDEOS,
      narrow: { track: `${MUSIC_TRACK} AND t.artist_id = @id`, ...NO_VIDEOS },
    },
    albums: {
      joins: `${MUSIC_JOIN} JOIN albums al ON al.id = t.album_id LEFT JOIN artists ar ON ar.id = al.artist_id`,
      id: 'al.id',
      fields: 'al.id AS id, al.title AS title, ar.name AS sub, al.artist_id AS artistId, al.cover AS cover',
      meta: `SELECT al.id AS id, al.title AS title, ar.name AS sub, al.artist_id AS artistId, al.cover AS cover
               FROM albums al LEFT JOIN artists ar ON ar.id = al.artist_id WHERE al.id = @id`,
      half: NO_VIDEOS,
      narrow: { track: `${MUSIC_TRACK} AND t.album_id = @id`, ...NO_VIDEOS },
    },
    // A song in two genres counts in both.
    genres: {
      joins: `${MUSIC_JOIN} JOIN track_genres tg ON tg.track_id = t.id JOIN genres g ON g.id = tg.genre_id`,
      id: 'g.id',
      fields: 'g.id AS id, g.name AS title, NULL AS sub, COUNT(DISTINCT t.artist_id) AS artists, NULL AS cover',
      meta: 'SELECT g.id AS id, g.name AS title, NULL AS sub, NULL AS cover FROM genres g WHERE g.id = @id',
      half: NO_VIDEOS,
      narrow: { track: `${MUSIC_TRACK} AND EXISTS (SELECT 1 FROM track_genres x WHERE x.track_id = t.id AND x.genre_id = @id)`, ...NO_VIDEOS },
    },
    podcasts: {
      joins: 'JOIN tracks t ON t.id = p.track_id JOIN podcasts pc ON pc.id = t.podcast_id',
      id: 'pc.id',
      fields: 'pc.id AS id, pc.name AS title, NULL AS sub, pc.cover AS cover, COUNT(DISTINCT t.id) AS episodes',
      meta: 'SELECT pc.id AS id, pc.name AS title, NULL AS sub, pc.cover AS cover FROM podcasts pc WHERE pc.id = @id',
      half: NO_VIDEOS,
      narrow: { track: ' AND t.podcast_id = @id', ...NO_VIDEOS },
    },
    books: {
      joins: `JOIN tracks t ON t.id = p.track_id JOIN audiobooks b ON b.id = t.audiobook_id AND b.kind <> 'drama'
              LEFT JOIN authors au ON au.id = b.author_id`,
      id: 'b.id',
      fields: 'b.id AS id, b.title AS title, au.name AS sub, b.cover AS cover',
      meta: `SELECT b.id AS id, b.title AS title, au.name AS sub, b.cover AS cover
               FROM audiobooks b LEFT JOIN authors au ON au.id = b.author_id WHERE b.id = @id AND b.kind <> 'drama'`,
      half: NO_VIDEOS,
      narrow: { track: ' AND t.audiobook_id = @id', ...NO_VIDEOS },
    },
    dramas: {
      joins: `JOIN tracks t ON t.id = p.track_id JOIN audiobooks b ON b.id = t.audiobook_id AND b.kind = 'drama'
              LEFT JOIN authors au ON au.id = b.author_id`,
      id: 'b.id',
      fields: 'b.id AS id, b.title AS title, au.name AS sub, b.cover AS cover',
      meta: `SELECT b.id AS id, b.title AS title, au.name AS sub, b.cover AS cover
               FROM audiobooks b LEFT JOIN authors au ON au.id = b.author_id WHERE b.id = @id AND b.kind = 'drama'`,
      half: NO_VIDEOS,
      narrow: { track: ' AND t.audiobook_id = @id', ...NO_VIDEOS },
    },
    movies: {
      joins: "JOIN videos v ON v.id = p.video_id JOIN video_titles vt ON vt.id = v.title_id AND vt.kind = 'movie'",
      id: 'vt.id',
      fields: 'vt.id AS id, vt.title AS title, NULL AS sub, vt.poster AS cover',
      meta: "SELECT vt.id AS id, vt.title AS title, NULL AS sub, vt.poster AS cover FROM video_titles vt WHERE vt.id = @id AND vt.kind = 'movie'",
      half: NO_TRACKS,
      narrow: { video: ' AND v.title_id = @id', ...NO_TRACKS },
      art: '/video-art/',
    },
    shows: {
      joins: "JOIN videos v ON v.id = p.video_id JOIN video_titles vt ON vt.id = v.title_id AND vt.kind <> 'movie'",
      id: 'vt.id',
      fields: 'vt.id AS id, vt.title AS title, NULL AS sub, vt.poster AS cover, COUNT(DISTINCT v.id) AS episodes',
      meta: "SELECT vt.id AS id, vt.title AS title, NULL AS sub, vt.poster AS cover FROM video_titles vt WHERE vt.id = @id AND vt.kind <> 'movie'",
      half: NO_TRACKS,
      narrow: { video: ' AND v.title_id = @id', ...NO_TRACKS },
      art: '/video-art/',
    },
  };
  return Object.hasOwn(listSpecs, name) ? listSpecs[name] : null;
}

export const STAT_LISTS = ['tracks', 'artists', 'albums', 'genres', 'podcasts', 'books', 'dramas', 'movies', 'shows'];

// Ties go by plays and then by id, so a page boundary never shows a row twice or drops one.
const RANK = 'ROW_NUMBER() OVER (ORDER BY seconds DESC, plays DESC, id)';

function shapeRows(name, spec, rows) {
  const genres = name === 'genres' ? genreCovers() : null;
  return rows.map(({ ownCover, total, ...r }) => {
    const out = { ...r, cover: r.cover ? `${spec.art || '/covers/'}${r.cover}` : null };
    if (name === 'artists') out.covers = mosaicCovers({ id: r.id, name: r.title, ownCover });
    if (genres) {
      out.covers = genres.get(r.id) || [];
      out.cover = out.covers[0] || null;
    }
    return out;
  });
}

/** One page of a ranked list for one period. */
export function statsTop(userId, name, options = {}) {
  const spec = listSpec(name);
  if (!spec) return null;
  const period = periodOf(userId, options);
  const limit = Math.max(1, Math.min(100, Math.round(Number(options.limit) || 50)));
  const offset = Math.max(0, Math.round(Number(options.offset) || 0));
  const q = periodQuery(userId, period, spec.half);
  const rows = db
    .prepare(
      `${q.with}, grouped AS (
         SELECT ${spec.fields}, ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds
           FROM sliced p ${spec.joins}
          WHERE ${q.where}
          GROUP BY ${spec.id}
       )
       SELECT *, ${RANK} AS rank, COUNT(*) OVER () AS total
         FROM grouped ORDER BY rank LIMIT @limit OFFSET @offset`
    )
    .all({ ...q.params, limit, offset });
  return {
    period,
    list: name,
    offset,
    total: rows.length ? rows[0].total : offset,
    items: shapeRows(name, spec, rows),
  };
}

/** One row of a list in detail: its place in the period, its history, when it is heard. */
export function statsItem(userId, name, id, options = {}) {
  const spec = listSpec(name);
  if (!spec || !Number.isInteger(id)) return null;
  const period = periodOf(userId, options);
  // The slicing narrowed to this item's plays, so its own numbers need no joins: joining back
  // to the genre or artist let SQLite start from that side and took two seconds for "Rock".
  const own = slices(spec.narrow.track || '', spec.narrow.video || '');
  const meta = db.prepare(spec.meta).get({ id });
  if (!meta) return null;
  const [item] = shapeRows(name, spec, [meta]);
  const { plays, seconds, starts } = db
    .prepare(
      `${own} SELECT ${PLAYS} AS plays, ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds,
              COUNT(DISTINCT p.id) AS starts FROM sliced p WHERE p.user_id = @userId`
    )
    .get({ userId, id });
  if (!starts) return null;
  // From the plays as they started, not from the hour slices.
  const { firstPlay, lastPlay } = db
    .prepare(`${own} SELECT MIN(at) AS firstPlay, MAX(at) AS lastPlay FROM source`)
    .get({ userId, id });

  const weekRows = db
    .prepare(
      `${own} SELECT ${RANGES.week.key('p.played_at')} AS key, ROUND(SUM(${SECONDS})) AS seconds
         FROM sliced p WHERE p.user_id = @userId GROUP BY 1`
    )
    .all({ userId, id });
  const byWeek = new Map(weekRows.map((w) => [w.key, w.seconds]));
  const weeks = [];
  const lastWeek = periodKey('week', NOW);
  for (let d = keyDate(periodKey('week', firstPlay)); dayStamp(d) <= lastWeek; d.setDate(d.getDate() + 7)) {
    weeks.push({ key: dayStamp(d), seconds: byWeek.get(dayStamp(d)) || 0 });
  }

  // The place in every month since the first play, against everything else of the same list.
  const half = slices(spec.half.track || '', spec.half.video || '');
  const monthRows = db
    .prepare(
      `${half}, per AS (
         SELECT ${RANGES.month.key('p.played_at')} AS month, ${spec.id} AS id,
                ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds
           FROM sliced p ${spec.joins} WHERE p.user_id = @userId GROUP BY 1, 2
       )
       SELECT month, rank, seconds FROM (
         SELECT month, id, seconds, ROW_NUMBER() OVER (PARTITION BY month ORDER BY seconds DESC, plays DESC, id) AS rank
           FROM per
       ) WHERE id = @id`
    )
    .all({ userId, id });
  const byMonth = new Map(monthRows.map((m) => [m.month, m]));
  const months = [];
  const lastMonth = periodKey('month', NOW);
  for (let d = keyDate(periodKey('month', firstPlay)); dayStamp(d).slice(0, 7) <= lastMonth; d.setMonth(d.getMonth() + 1)) {
    const key = dayStamp(d).slice(0, 7);
    months.push({ key, rank: byMonth.get(key)?.rank ?? null, seconds: byMonth.get(key)?.seconds || 0 });
  }

  const q = periodQuery(userId, period, spec.half);
  const inPeriod =
    db
      .prepare(
        `${q.with}, grouped AS (
           SELECT ${spec.id} AS id, ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds
             FROM sliced p ${spec.joins} WHERE ${q.where} GROUP BY ${spec.id}
         )
         SELECT rank, plays, seconds FROM (SELECT *, ${RANK} AS rank FROM grouped) WHERE id = @id`
      )
      .get({ ...q.params, id }) || null;

  // Weekday Monday = 0; the hour is the one the most time fell into.
  const clock = db
    .prepare(
      `${own} SELECT (CAST(strftime('%w', p.played_at) AS INTEGER) + 6) % 7 AS weekday,
              CAST(strftime('%H', p.played_at) AS INTEGER) AS hour, SUM(${SECONDS}) AS seconds
         FROM sliced p WHERE p.user_id = @userId GROUP BY 1, 2`
    )
    .all({ userId, id });
  const best = (pick, size) => {
    const sums = new Array(size).fill(0);
    for (const c of clock) sums[c[pick]] += c.seconds;
    const max = Math.max(...sums);
    return max > 0 ? sums.indexOf(max) : null;
  };

  return {
    period,
    list: name,
    item,
    inPeriod,
    total: { plays, seconds, starts, skips: starts - plays, firstPlay, lastPlay },
    weeks,
    months,
    habit: { weekday: best('weekday', 7), hour: best('hour', 24) },
  };
}

/** The general numbers of one period, counting only the media asked for. */
export function statsOverview(userId, options = {}) {
  const period = periodOf(userId, options);
  const media = parseMedia(options.media);
  const only = mediaClause(media);
  const q = periodQuery(userId, period);

  const totals = db
    .prepare(
      `${q.with} SELECT ${PLAYS} AS plays, ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds,
              COUNT(DISTINCT date(p.played_at)) AS activeDays,
              ${musicOnly('t.id')} AS tracks,
              ${musicOnly('t.artist_id')} AS artists,
              ${musicOnly('t.album_id')} AS albums ${FROM_ALL}
        WHERE ${q.where}${only}`
    )
    .get(q.params);

  // Songs whose first counted play falls into the period.
  const firstHeard = `SELECT MIN(datetime(p.played_at, 'localtime')) AS at FROM plays p
      JOIN tracks t ON t.id = p.track_id${MUSIC_TRACK}
     WHERE p.user_id = @userId AND ${PLAY_COUNTED} GROUP BY t.id`;
  const discovered = media.includes('music')
    ? db
        .prepare(
          period.key
            ? `SELECT COUNT(*) AS c FROM (${firstHeard}) WHERE ${RANGES[period.range].key('at')} = @period`
            : `SELECT COUNT(*) AS c FROM (${firstHeard})`
        )
        .get(period.key ? { userId, period: period.key } : { userId }).c
    : 0;

  const chartRows = db
    .prepare(
      `${q.with} SELECT ${RANGES[period.range].inner('p.played_at')} AS key,
              ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds ${FROM_ALL}
        WHERE ${q.where}${only}
        GROUP BY 1 ORDER BY 1`
    )
    .all(q.params);

  // How long each list is in this period, unfiltered: the lists are one medium each.
  const lists = db
    .prepare(
      `${q.with} SELECT ${musicOnly('t.id')} AS tracks, ${musicOnly('t.artist_id')} AS artists,
              ${musicOnly('t.album_id')} AS albums,
              COUNT(DISTINCT t.podcast_id) AS podcasts,
              COUNT(DISTINCT CASE WHEN b.kind <> 'drama' THEN b.id END) AS books,
              COUNT(DISTINCT CASE WHEN b.kind = 'drama' THEN b.id END) AS dramas,
              COUNT(DISTINCT CASE WHEN vt.kind = 'movie' THEN vt.id END) AS movies,
              COUNT(DISTINCT CASE WHEN vt.kind <> 'movie' THEN vt.id END) AS shows ${FROM_ALL}
        WHERE ${q.where}`
    )
    .get(q.params);
  const genreQ = periodQuery(userId, period, NO_VIDEOS);
  lists.genres = db
    .prepare(
      `${genreQ.with} SELECT COUNT(DISTINCT tg.genre_id) AS c FROM sliced p ${MUSIC_JOIN}
         JOIN track_genres tg ON tg.track_id = t.id WHERE ${genreQ.where}`
    )
    .get(genreQ.params).c;

  // Every kind, unfiltered: the split is what tells which media there are to pick.
  const kindRows = db
    .prepare(
      `${q.with} SELECT ${KIND} AS kind, ${PLAYS} AS plays, ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds ${FROM_ALL}
        WHERE ${q.where} GROUP BY 1`
    )
    .all(q.params);
  const kinds = {};
  for (const kind of KINDS) kinds[kind] = { plays: 0, seconds: 0 };
  for (const r of kindRows) if (kinds[r.kind]) kinds[r.kind] = { plays: r.plays, seconds: r.seconds };

  // Lifetime, over every day since the first play, quiet ones included.
  const life = db
    .prepare(
      `${WITH_SLICES} SELECT ${PLAYS} AS plays, ROUND(COALESCE(SUM(${SECONDS}), 0)) AS seconds,
              COUNT(DISTINCT date(p.played_at)) AS activeDays ${FROM_ALL}
        WHERE p.user_id = @userId${only}`
    )
    .get({ userId });
  const bestDay =
    db
      .prepare(
        `${WITH_SLICES} SELECT date(p.played_at) AS day, ROUND(SUM(${SECONDS})) AS seconds ${FROM_ALL}
          WHERE p.user_id = @userId${only} GROUP BY 1 ORDER BY seconds DESC LIMIT 1`
      )
      .get({ userId }) || null;
  const days = period.firstPlay
    ? Math.max(1, Math.round((keyDate(dayStamp(new Date())) - keyDate(period.firstPlay.slice(0, 10))) / 86400000) + 1)
    : 1;

  return {
    period,
    media,
    totals: { ...totals, discovered },
    lists,
    chart: chartRows,
    kinds,
    lifetime: {
      ...life,
      days,
      bestDay,
      average: {
        day: life.seconds / days,
        activeDay: life.activeDays ? life.seconds / life.activeDays : 0,
        play: life.plays ? life.seconds / life.plays : 0,
        playsPerDay: life.plays / days,
      },
    },
  };
}

/** Calendar, clock, weekdays and records of one period, counting only the media asked for. */
export function statsHabits(userId, options = {}) {
  const period = periodOf(userId, options);
  const media = parseMedia(options.media);
  const only = mediaClause(media);
  const q = periodQuery(userId, period);

  const days = db
    .prepare(
      `${q.with} SELECT date(p.played_at) AS day, ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds ${FROM_ALL}
        WHERE ${q.where}${only} GROUP BY 1 ORDER BY 1`
    )
    .all(q.params);
  const clock = db
    .prepare(
      `${q.with} SELECT (CAST(strftime('%w', p.played_at) AS INTEGER) + 6) % 7 AS weekday,
              CAST(strftime('%H', p.played_at) AS INTEGER) AS hour, ROUND(SUM(${SECONDS})) AS seconds ${FROM_ALL}
        WHERE ${q.where}${only} GROUP BY 1, 2`
    )
    .all(q.params);
  const hours = new Array(24).fill(0);
  const weekdays = new Array(7).fill(0);
  for (const c of clock) {
    hours[c.hour] += c.seconds;
    weekdays[c.weekday] += c.seconds;
  }

  // Records from the days: the longest run of days with listening, the best day and week.
  let streak = null;
  let run = null;
  let prev = null;
  const weeks = new Map();
  for (const d of days) {
    const date = keyDate(d.day);
    const next = prev && dayStamp(new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 1)) === d.day;
    run = next ? { ...run, days: run.days + 1, to: d.day } : { days: 1, from: d.day, to: d.day };
    if (!streak || run.days > streak.days) streak = run;
    prev = date;
    const monday = dayStamp(new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7)));
    weeks.set(monday, (weeks.get(monday) || 0) + d.seconds);
  }
  const bestDay = days.reduce((a, d) => (!a || d.seconds > a.seconds ? d : a), null);
  const bestWeek = [...weeks].reduce((a, [key, seconds]) => (!a || seconds > a.seconds ? { key, seconds } : a), null);
  const seconds = days.reduce((s, d) => s + d.seconds, 0);

  // Days the period has had so far, from the first play on at the earliest.
  const today = dayStamp(new Date());
  const window = windowOf(period.range, period.key);
  let from = period.firstPlay ? period.firstPlay.slice(0, 10) : today;
  let to = today;
  if (window) {
    const start = dayStamp(keyDate(period.key));
    const after = keyDate(window.to.slice(0, 10));
    const end = dayStamp(new Date(after.getFullYear(), after.getMonth(), after.getDate() - 1));
    if (start > from) from = start;
    if (end < to) to = end;
  }
  const elapsed = to >= from ? Math.round((keyDate(to) - keyDate(from)) / 86400000) + 1 : 0;

  return {
    period,
    media,
    days,
    hours,
    weekdays,
    records: {
      seconds,
      activeDays: days.length,
      elapsedDays: elapsed,
      perActiveDay: days.length ? seconds / days.length : 0,
      streak,
      bestDay,
      bestWeek,
    },
  };
}

/** Music of one period by the decade it came out in; `decade` is null without a year. */
export function statsDecades(userId, options = {}) {
  const period = periodOf(userId, options);
  const q = periodQuery(userId, period, NO_VIDEOS);
  const decades = db
    .prepare(
      `${q.with} SELECT (COALESCE(NULLIF(al.year, 0), NULLIF(t.year, 0)) / 10) * 10 AS decade,
              ${PLAYS} AS plays, ROUND(SUM(${SECONDS})) AS seconds
         FROM sliced p ${MUSIC_JOIN} LEFT JOIN albums al ON al.id = t.album_id
        WHERE ${q.where} GROUP BY 1 ORDER BY 1`
    )
    .all(q.params);
  return { period, decades };
}

/** How much of the music library the period reached. */
export function statsCoverage(userId, options = {}) {
  const period = periodOf(userId, options);
  const key = period.key ? ` AND ${RANGES[period.range].key("datetime(p.played_at, 'localtime')")} = @period` : '';
  const heard = db
    .prepare(
      `SELECT COUNT(DISTINCT t.id) AS c FROM plays p
         JOIN tracks t ON t.id = p.track_id AND ${PRESENT_MUSIC}
        WHERE p.user_id = @userId AND ${PLAY_COUNTED}${key}`
    )
    .get(period.key ? { userId, period: period.key } : { userId }).c;
  const library = libraryStats();
  return { period, library, coverage: { heard, total: library.tracks } };
}
