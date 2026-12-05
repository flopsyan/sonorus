// One renderer per route. Each returns { title, html } and may return an
// `after(root)` hook for wiring up controls that need more than event
// delegation (drag and drop, file pickers, polling).

import { api, errorText } from './api.js';
import { icon } from './icons.js';
import * as fmt from './format.js';
import { esc, art, coverMosaic, mosaic, trackList, episodeList, paintProgress, card, listRow, empty, stars, toast, modal, closeModal, confirmDialog } from './ui.js';
import * as qualityPref from './quality.js';
import { mountReader, readerHtml } from './reading.js';

// --- Shared bits ------------------------------------------------------------

function pageHead(label, title, meta, actions = '') {
  return `<div class="page-head">
      <span class="rack-label">${esc(label)}</span>
      <div class="page-head-row">
        <div>
          <h1>${esc(title)}</h1>
          ${meta ? `<div class="page-meta">${meta}</div>` : ''}
        </div>
        ${actions ? `<div class="page-actions">${actions}</div>` : ''}
      </div>
    </div>`;
}

// `zoom` is the URL of the picture behind the artwork: with one, the tile turns
// into a button that opens the cover at full size.
function detailHead({
  label, title, meta, artHtml, round = false, portrait = false, actions, zoom = '',
}) {
  // `portrait` for a book, whose cover is taller than it is wide - see `card`.
  const shape = `${round ? ' round' : ''}${portrait ? ' portrait' : ''}`;
  const tile = zoom
    ? `<button type="button" class="detail-art zoomable${shape}"
         data-zoom="${esc(zoom)}" data-zoom-label="${esc(title)}"
         aria-label="Bild vergrößern">${artHtml}</button>`
    : `<div class="detail-art${shape}">${artHtml}</div>`;

  return `<div class="detail-head">
      ${tile}
      <div class="detail-text">
        <span class="rack-label">${esc(label)}</span>
        <h1>${esc(title)}</h1>
        <div class="detail-facts">${meta}</div>
        <div class="detail-actions">${actions}</div>
      </div>
    </div>`;
}

// The two buttons every collection gets. `scope` is read back in app.js to
// know which list to hand the player.
function playActions(scope) {
  return `<button type="button" class="btn btn-primary" data-play-all="${scope}">
        ${icon('play', 16)} Abspielen
      </button>
      <button type="button" class="btn btn-ghost" data-shuffle-all="${scope}">
        ${icon('shuffle', 16)} Mischen
      </button>`;
}

function facts(parts) {
  return parts.filter(Boolean).join(' <span class="dot">·</span> ');
}

// --- Grid or list, per collection -------------------------------------------
// Kept per collection, so the albums can be a list while the interpreters stay a grid.
// Stored through ctx.setPref, so the choice follows the account to another device.

const COLLECTION_VIEWS = ['grid', 'list'];

function collectionView(ctx, key) {
  const saved = ((ctx && ctx.prefs && ctx.prefs.collectionView) || {})[key];
  return COLLECTION_VIEWS.includes(saved) ? saved : 'grid';
}

function viewSwitch(key, current) {
  const button = (value, label, iconName) =>
    `<button type="button" class="switch-icon${value === current ? ' active' : ''}"
       data-collection-view="${key}" data-view-value="${value}"
       aria-label="${esc(label)}" title="${esc(label)}" aria-pressed="${value === current}">${icon(iconName, 16)}</button>`;
  return `<div class="seg-switch view-switch" role="group" aria-label="Ansicht">
      ${button('grid', 'Kacheln', 'grid')}${button('list', 'Liste', 'rows')}
    </div>`;
}

// One entry per item, in whichever of the two shapes is switched on. `items`
// are the arguments `card`/`listRow` share, so a collection describes itself
// once and the view decides how it is drawn.
function collection(view, items) {
  return view === 'list'
    ? `<div class="list-rows">${items.map(listRow).join('')}</div>`
    : `<div class="grid">${items.map(card).join('')}</div>`;
}

// Favourites stand in a section of their own above the full list, and stay in it too.
function withFavorites(view, items, allLabel) {
  const favorites = items.filter((item) => item.favorite);
  if (!favorites.length) return collection(view, items);
  return `<section class="section">
      <div class="section-head"><h2>Favoriten</h2></div>
      ${collection(view, favorites)}
    </section>
    <section class="section">
      <div class="section-head"><h2>${esc(allLabel)}</h2></div>
      ${collection(view, items)}
    </section>`;
}

// `kind` is the collection's path, the same word the API uses. The filled heart is
// drawn larger because the outline's stroke makes the empty one read bigger.
function favoriteButton(kind, id, on) {
  return `<button type="button" class="btn btn-ghost btn-icon btn-fav${on ? ' is-on' : ''}"
      data-favorite="${kind}" data-favorite-id="${id}" aria-pressed="${on}"
      aria-label="Favorit" title="${on ? 'Favorit' : 'Zu Favoriten'}">
      ${on ? icon('heart', 28) : icon('heart-outline', 26)}
    </button>`;
}

// What the list's context menu needs to know: which collection, and what is already a favourite.
function favoriteState(kind, list) {
  return { kind, ids: new Set(list.filter((item) => item.favorite).map((item) => item.id)) };
}

// --- Home -------------------------------------------------------------------

// The song of the day is at least two months unheard, so it is counted in months and years.
function lastHeard(days) {
  if (days === null || days === undefined) return '';
  if (days <= 1) return 'Zuletzt gestern gehört';
  if (days < 60) return `Zuletzt vor ${days} Tagen gehört`;
  const months = Math.round(days / 30.44);
  if (months < 24) return `Zuletzt vor ${months} Monaten gehört`;
  return `Zuletzt vor ${Math.round(days / 365.25)} Jahren gehört`;
}

function dailySection(daily) {
  const t = daily.track;
  const albumHref = t.albumId ? `/albums/${t.albumId}` : '';
  const heard = lastHeard(daily.daysSince);
  return `<section class="section">
      <div class="section-head"><h2>Heute aufgelegt</h2></div>
      <div class="daily">
        <span class="daily-art">${art(t.cover, t.album || t.title)}</span>
        <div class="daily-text">
          <h3 class="daily-title">${esc(t.title)}</h3>
          <div class="daily-by">${t.artistId ? `<a href="/artists/${t.artistId}" data-link>${esc(t.artist)}</a>` : esc(t.artist)}</div>
          <div class="daily-facts">${facts([
            albumHref ? `<a href="${albumHref}" data-link>${esc(t.album)}</a>` : 'Single',
            esc(t.releaseDate.slice(0, 4)),
            fmt.duration(t.duration),
          ])}</div>
          ${stars(t.stars, t.id)}
          ${heard ? `<p class="daily-heard">${heard}</p>` : ''}
        </div>
        <div class="daily-actions">
          <button type="button" class="btn btn-primary" data-play-track="${t.id}">${icon('play', 16)} Abspielen</button>
          ${albumHref ? `<a class="btn btn-ghost" href="${albumHref}" data-link>Zum Album</a>` : ''}
        </div>
      </div>
    </section>`;
}

// A random run has no page to go back to, so its tile is the button that starts a new one.
function resumeTile(tile) {
  const artHtml = tile.covers.length
    ? coverMosaic(tile.covers, tile.title)
    : `<span class="resume-sym">${icon(tile.icon || 'music', 18)}</span>`;
  const inner = `<span class="resume-art${tile.round ? ' round' : ''}">${artHtml}</span>
      <span class="resume-text">
        <span class="resume-title">${esc(tile.title)}</span>
        <span class="resume-sub">${esc(tile.sub)}</span>
      </span>`;
  if (tile.kind === 'shuffle') {
    return `<button type="button" class="resume-tile" data-play-source="${esc(tile.key)}">${inner}
        <span class="resume-play" aria-hidden="true">${icon('shuffle', 15)}</span>
      </button>`;
  }
  return `<a class="resume-tile" href="/${esc(tile.key)}" data-link>${inner}
      <button type="button" class="resume-play" data-play-source="${esc(tile.key)}"
        aria-label="${esc(tile.title)} abspielen">${icon('play', 15)}</button>
    </a>`;
}

function favoritesSection(fav) {
  const rows = [];
  if (fav.artists.length) {
    rows.push(`<div class="fav-row">
        <span class="rack-label">Interpreten</span>
        <div class="grid row">${fav.artists
          .map((a) => card({ href: `/artists/${a.id}`, cover: a.cover, covers: a.covers, title: a.name, round: true }))
          .join('')}</div>
      </div>`);
  }
  if (fav.albums.length) {
    rows.push(`<div class="fav-row">
        <span class="rack-label">Alben</span>
        <div class="grid row">${fav.albums
          .map((a) =>
            card({ href: `/albums/${a.id}`, cover: a.cover, title: a.title, sub: a.artist, playAction: `data-play-album="${a.id}"` })
          )
          .join('')}</div>
      </div>`);
  }
  if (fav.genres.length) {
    rows.push(`<div class="fav-row">
        <span class="rack-label">Genres</span>
        <div class="chip-row">${fav.genres
          .map((g) => `<a class="chip" href="/genres/${g.id}" data-link>${esc(g.name)} <span class="num">${fmt.number(g.trackCount)}</span></a>`)
          .join('')}</div>
      </div>`);
  }
  if (!rows.length) return '';
  return `<section class="section">
      <div class="section-head"><h2>Favoriten</h2></div>
      ${rows.join('')}
    </section>`;
}

// Best first, then what is still waiting; each part opens its star list.
const RATING_PARTS = [5, 4, 3, 2, 1, 0];
const ratingName = (n) => (n === 0 ? 'Nicht bewertet' : n === 1 ? '1 Stern' : `${n} Sterne`);

// A part without `href` has no list to open, so it is drawn as a span.
function sharePanel(heading, done, parts) {
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  if (!total) return '';
  const shown = parts.filter((p) => p.count);
  const tag = (p, attrs, inner = '') =>
    p.href ? `<a href="${p.href}" data-link ${attrs}>${inner}</a>` : `<span ${attrs}>${inner}</span>`;
  return `<section class="section">
      <div class="section-head"><h2>${heading}</h2></div>
      <div class="rating-panel">
        <p class="rating-top"><b class="num">${fmt.percent(done / total)}</b>
          ${fmt.number(done)} von ${fmt.plural(total, 'Song', 'Songs')}</p>
        <div class="rating-bar" aria-hidden="true">${shown
          .map((p) => tag(p, `class="${p.cls}"${p.href ? ' tabindex="-1"' : ''} data-share="${p.count}"`))
          .join('')}</div>
        <div class="rating-legend">${shown
          .map((p) => tag(p, '', `<i class="${p.cls}"></i>${p.label} <span class="num">${fmt.number(p.count)}</span>`))
          .join('')}</div>
      </div>
    </section>`;
}

function ratingSection(counts) {
  const rated = [1, 2, 3, 4, 5].reduce((sum, n) => sum + (counts[n] || 0), 0);
  return sharePanel(
    'Bewertet',
    rated,
    RATING_PARTS.map((n) => ({ cls: `rs-${n}`, href: `/stars/${n}`, label: ratingName(n), count: counts[n] || 0 }))
  );
}

function lyricsSection(counts) {
  return sharePanel('Lyrics', counts.file + counts.lrc, [
    { cls: 'rs-5', label: 'In der Datei', count: counts.file },
    { cls: 'rs-3', label: 'LRC-Datei', count: counts.lrc },
    { cls: 'rs-0', label: 'Keine Lyrics', count: counts.none },
  ]);
}

export async function home() {
  const data = await api.home();
  const s = data.stats;

  // The same five counts and the same playtime as the statistics page, so it
  // is laid out the same way: the counts in one row, the playtime across the
  // second, where a four-digit hour count still fits on one line.
  const readout = `<div class="readout split">
      ${readoutCell('Songs', fmt.number(s.tracks))}
      ${readoutCell('Interpreten', fmt.number(s.artists))}
      ${readoutCell('Alben', fmt.number(s.albums))}
      ${readoutCell('Singles', fmt.number(s.singles))}
      ${readoutCell('Genres', fmt.number(s.genres))}
      ${readoutCell('Spielzeit', fmt.durationRack(s.duration), { accent: true, span: 10 })}
    </div>`;

  if (!s.tracks) {
    return {
      title: 'Start',
      html: `${pageHead('Bibliothek', 'Sonorus', '')}
        ${empty(
          'Noch keine Musik gefunden',
          'Sonorus liest den Ordner, den du unter MUSIC_DIR eingehängt hast. Starte einen Scan, sobald dort Dateien liegen.',
          '<a href="/settings" class="btn btn-primary" data-link>Zu den Einstellungen</a>'
        )}`,
    };
  }

  return {
    title: 'Start',
    // The song of the day is what "Abspielen" and the stars look up.
    tracks: data.daily ? [data.daily.track] : [],
    html: `${pageHead('Bibliothek', 'Deine Sammlung', '')}
      ${readout}
      <div class="hero-actions">
        <button type="button" class="btn btn-primary" data-shuffle-library>${icon('shuffle', 16)} Zufallsmix starten</button>
        ${
          // Rating is done by ear, and picking the next unrated song out of thousands by hand
          // is what makes it stop happening. Only offered while anything is left to rate.
          data.unrated
            ? `<button type="button" class="btn btn-ghost" data-shuffle-unrated>
                ${icon('star-outline', 16)} Unbewertete mischen
              </button>`
            : ''
        }
        <a class="btn btn-ghost" href="/tracks" data-link>${icon('music', 16)} Alle Songs</a>
      </div>
      ${data.daily ? dailySection(data.daily) : ''}
      ${
        data.resume.length
          ? `<section class="section">
              <div class="section-head"><h2>Weiterhören</h2></div>
              <div class="resume-grid">${data.resume.map(resumeTile).join('')}</div>
            </section>`
          : ''
      }
      ${favoritesSection(data.favorites)}
      ${ratingSection(data.stars)}
      ${lyricsSection(data.lyrics)}`,
    // The bar's shares are data, not markup: the CSP forbids inline style attributes.
    after(root) {
      root.querySelectorAll('.rating-bar [data-share]').forEach((part) => {
        part.style.flexGrow = part.dataset.share;
      });
    },
  };
}

// --- All songs --------------------------------------------------------------

// The sort survives the session: without one in the URL, the last one the
// account used is the one that applies (app.js writes it on every click).
export async function tracks(params, ctx) {
  const saved = ctx.prefs.trackSort || {};
  const sort = params.get('sort') || saved.key || 'title';
  const dir = params.get('dir') || saved.dir || 'asc';
  // The whole library, not a page of it: the buttons under this head play what
  // is in `list`, so a limit here is a limit on what "Abspielen" means.
  const { tracks: list, total } = await api.tracks({ sort, dir });

  return {
    title: 'Alle Songs',
    tracks: list,
    html: `${pageHead('Bibliothek', 'Alle Songs', fmt.plural(total, 'Song', 'Songs'), playActions('view'))}
      ${
        list.length
          ? trackList(list, { sort: { key: sort, dir } })
          : empty('Keine Songs', 'Die Bibliothek ist leer. Starte einen Scan in den Einstellungen.')
      }`,
  };
}

// --- Artists ----------------------------------------------------------------

export async function artists(_params, ctx) {
  const { artists: list } = await api.artists();
  const view = collectionView(ctx, 'artists');
  return {
    title: 'Interpreten',
    favorites: favoriteState('artists', list),
    html: `${pageHead(
      'Bibliothek',
      'Interpreten',
      fmt.plural(list.length, 'Interpret', 'Interpreten'),
      viewSwitch('artists', view)
    )}
      ${
        list.length
          ? withFavorites(
              view,
              // No play button on an artist: a round tile clips its corner,
              // and an artist is a place you go to, not a queue you start.
              list.map((a) => ({
                href: `/artists/${a.id}`,
                cover: a.cover,
                // Empty for every interpret but Various, which has no face of
                // its own and shows what it is made of instead.
                covers: a.covers,
                title: a.name,
                // Name over count, the two lines a track row has - which is
                // what makes a row here exactly as tall as a song there.
                sub: fmt.plural(a.trackCount, 'Song', 'Songs'),
                round: true,
                favorite: a.favorite,
              })),
              'Alle Interpreten'
            )
          : empty('Keine Interpreten', 'Jeder Ordner direkt im Musikordner ist ein Interpret. Starte einen Scan, sobald dort etwas liegt.')
      }`,
  };
}

export async function artist(params) {
  const { artist: data } = await api.artist(params.id);
  const total = data.tracks.reduce((sum, t) => sum + t.duration, 0);

  // Filled only for Various (mosaicCovers() on the server): the compilation folder is no
  // person, so it shows the records it is made of, not whichever one is newest.
  const covers = data.covers || [];

  // The way into "nur die 5-Sterne-Songs von diesem Interpreten": one switch per
  // rating this artist has, each one click away from its list, where they can be
  // combined the same way the star playlists are.
  const ratings = ratingsOf(data.tracks);

  // Songs lying directly in the artist folder are no album, so they get a
  // folder of their own next to the albums instead of inventing one.
  const singlesCard = data.singles.length
    ? card({
        href: `/artists/${data.id}/singles`,
        cover: (data.singles.find((t) => t.cover) || {}).cover,
        title: 'Singles',
        sub: fmt.plural(data.singles.length, 'Song', 'Songs'),
        playAction: `data-play-singles="${data.id}"`,
      })
    : '';

  return {
    title: data.name,
    tracks: data.tracks,
    html: `${detailHead({
      label: 'Interpret',
      title: data.name,
      round: true,
      artHtml: covers.length ? coverMosaic(covers, data.name) : art(data.cover, data.name),
      // A mosaic is four pictures and none of them is the interpret, so there
      // is nothing to open at full size.
      zoom: covers.length ? '' : data.cover,
      meta: facts([
        fmt.plural(data.albums.length, 'Album', 'Alben'),
        data.singles.length ? fmt.plural(data.singles.length, 'Single', 'Singles') : '',
        fmt.plural(data.tracks.length, 'Song', 'Songs'),
        fmt.durationLong(total),
      ]),
      actions: `${playActions('view')}
        <button type="button" class="btn btn-ghost" data-edit-artist="${data.id}">
          ${icon('edit', 16)} Bearbeiten
        </button>
        ${favoriteButton('artists', data.id, data.favorite)}`,
    })}
      ${
        ratings.length
          ? `<section class="section">
              <div class="section-head"><h2>Nach Bewertung</h2></div>
              ${starPicker([], { base: `/artists/${data.id}/stars`, available: ratings })}
            </section>`
          : ''
      }
      ${
        data.albums.length || singlesCard
          ? `<section class="section">
              <div class="section-head"><h2>Alben</h2></div>
              <div class="grid">${data.albums
                .map((a) =>
                  card({
                    href: `/albums/${a.id}`,
                    cover: a.cover,
                    title: a.title,
                    sub: a.year ? String(a.year) : fmt.plural(a.trackCount, 'Song', 'Songs'),
                    playAction: `data-play-album="${a.id}"`,
                  })
                )
                .join('')}${singlesCard}</div>
            </section>`
          : ''
      }
      <section class="section">
        <div class="section-head"><h2>Alle Songs</h2></div>
        ${trackList(data.tracks)}
      </section>`,
  };
}

// The singles of one artist: everything that sits directly in the artist
// folder, shown as a collection of its own without pretending to be an album.
export async function artistSingles(params) {
  const { artist: data } = await api.artist(params.id);
  const total = data.singles.reduce((sum, t) => sum + t.duration, 0);

  return {
    title: `${data.name} · Singles`,
    tracks: data.singles,
    html: `${detailHead({
      label: 'Singles',
      title: 'Singles',
      artHtml: mosaic(data.singles, 'Singles'),
      meta: facts([
        `<a href="/artists/${data.id}" data-link>${esc(data.name)}</a>`,
        fmt.plural(data.singles.length, 'Song', 'Songs'),
        fmt.durationLong(total),
      ]),
      actions: data.singles.length ? playActions('view') : '',
    })}
      ${
        data.singles.length
          ? trackList(data.singles, { year: true })
          : empty(
              'Keine Singles',
              'Einzelne Dateien, die direkt im Ordner des Interpreten liegen, erscheinen hier.'
            )
      }`,
  };
}

// --- Albums -----------------------------------------------------------------

// Both directions are spelled out instead of hiding one behind a reverse
// button: "Z-A" says what it does, an arrow next to "Jahr" would not.
const ALBUM_SORTS = [
  ['title', 'asc', 'Titel A-Z'],
  ['title', 'desc', 'Titel Z-A'],
  ['artist', 'asc', 'Interpret A-Z'],
  ['artist', 'desc', 'Interpret Z-A'],
  ['year', 'desc', 'Jahr, neueste zuerst'],
  ['year', 'asc', 'Jahr, älteste zuerst'],
  ['tracks', 'desc', 'Songs, meiste zuerst'],
  ['tracks', 'asc', 'Songs, wenigste zuerst'],
];

export async function albums(params, ctx) {
  // Without a sort in the URL the last one the account picked applies, so a
  // choice made once stays until it is changed again.
  const saved = ctx.prefs.albumSort || {};
  const sort = params.get('sort') || saved.key || 'title';
  const dir = params.get('dir') || saved.dir || 'asc';
  const { albums: list } = await api.albums({ sort, dir });

  const sortOptions = ALBUM_SORTS.map(
    ([key, direction, label]) =>
      `<option value="${key}:${direction}"${
        key === sort && direction === dir ? ' selected' : ''
      }>${label}</option>`
  ).join('');

  const view = collectionView(ctx, 'albums');

  return {
    title: 'Alben',
    favorites: favoriteState('albums', list),
    html: `${pageHead(
      'Bibliothek',
      'Alben',
      fmt.plural(list.length, 'Album', 'Alben'),
      `${viewSwitch('albums', view)}
       <label class="sr-only" for="album-sort">Sortierung</label>
       <select id="album-sort" data-album-sort>${sortOptions}</select>`
    )}
      ${
        list.length
          ? withFavorites(
              view,
              list.map((a) => ({
                href: `/albums/${a.id}`,
                cover: a.cover,
                title: a.title,
                sub: a.year ? `${a.artist} · ${a.year}` : a.artist,
                find: a.artist,
                meta: fmt.plural(a.trackCount, 'Song', 'Songs'),
                playAction: `data-play-album="${a.id}"`,
                favorite: a.favorite,
              })),
              'Alle Alben'
            )
          : empty('Keine Alben', 'Ein Album ist ein Unterordner im Ordner eines Interpreten. Dateien, die direkt beim Interpreten liegen, sind Singles.')
      }`,
    // Sorting is not a place in the history, it is the same page seen
    // differently - and the router owns the history entries, so it has to do
    // the navigating.
    after(root, ctx2) {
      const select = root.querySelector('[data-album-sort]');
      if (select) {
        select.addEventListener('change', () => {
          const [key, direction] = select.value.split(':');
          ctx2.setPref('albumSort', { key, dir: direction });
          ctx2.navigate(`/albums?sort=${key}&dir=${direction}`, { replace: true });
        });
      }
    },
  };
}

export async function album(params) {
  const { album: data } = await api.album(params.id);
  return {
    title: data.title,
    tracks: data.tracks,
    html: `${detailHead({
      label: 'Album',
      title: data.title,
      artHtml: art(data.cover, data.title),
      zoom: data.cover,
      meta: facts([
        data.artistId
          ? `<a href="/artists/${data.artistId}" data-link>${esc(data.artist)}</a>`
          : esc(data.artist),
        // The one place the full release date is spelled out. A grid or a list
        // has room for the year, and that is all they show.
        fmt.releaseDate(data.releaseDate),
        fmt.plural(data.trackCount, 'Song', 'Songs'),
        fmt.durationLong(data.duration),
      ]),
      actions: `${playActions('view')}
        <button type="button" class="btn btn-ghost" data-edit-album="${data.id}">
          ${icon('edit', 16)} Bearbeiten
        </button>
        ${favoriteButton('albums', data.id, data.favorite)}`,
    })}
      ${trackList(data.tracks, { numbering: 'track' })}`,
  };
}

// --- Podcasts ---------------------------------------------------------------
// The spoken-word side of the library. Deliberately not built like the music
// collections: a show is a feed you follow, so what the page is about is what is
// new and what is half-finished - not how much of it there is.

const EPISODE_SORTS = ['new', 'old'];

function episodeSort(params, ctx) {
  const saved = (ctx && ctx.prefs && ctx.prefs.episodeSort) || '';
  const wanted = params.get('sort') || saved;
  return EPISODE_SORTS.includes(wanted) ? wanted : 'new';
}

function sortSwitch(current) {
  const button = (value, label) =>
    `<button type="button" class="switch-text${value === current ? ' active' : ''}"
       data-episode-sort="${value}" aria-pressed="${value === current}">${label}</button>`;
  return `<div class="seg-switch" role="group" aria-label="Reihenfolge">
      ${button('new', 'Neueste zuerst')}${button('old', 'Älteste zuerst')}
    </div>`;
}

export async function podcasts(_params, ctx) {
  const data = await api.podcasts();
  const list = data.podcasts;
  const view = collectionView(ctx, 'podcasts');
  const s = data.stats;

  if (!list.length) {
    return {
      title: 'Podcasts',
      html: `${pageHead('Bibliothek', 'Podcasts', '')}
        ${empty(
          'Noch keine Podcasts gefunden',
          'Sonorus liest den Ordner, den du unter PODCAST_DIR eingehängt hast - ein Unterordner je Sendung, die Folgen darin. Starte einen Scan, sobald dort Dateien liegen.',
          '<a href="/settings" class="btn btn-primary" data-link>Zu den Einstellungen</a>'
        )}`,
    };
  }

  return {
    title: 'Podcasts',
    // What the transport plays from this page: the episodes that are still
    // running, in the order they are shown.
    tracks: data.continue,
    html: `${pageHead(
      'Bibliothek',
      'Podcasts',
      facts([
        fmt.plural(s.shows, 'Sendung', 'Sendungen'),
        fmt.plural(s.episodes, 'Folge', 'Folgen'),
        `${fmt.number(s.unplayed)} ungehört`,
      ]),
      viewSwitch('podcasts', view)
    )}
      ${
        data.continue.length
          ? `<section class="section">
              <div class="section-head"><h2>Weiterhören</h2></div>
              ${episodeList(data.continue, { showName: true })}
            </section>`
          : ''
      }
      <section class="section">
        <div class="section-head"><h2>Sendungen</h2></div>
        ${collection(
          view,
          // No play button on a show, for the same reason an interpret has
          // none: it is a place you go to, not a queue you start - which of 361
          // episodes would it even begin with.
          list.map((p) => ({
            href: `/podcasts/${p.id}`,
            cover: p.cover,
            title: p.name,
            sub: `${fmt.number(p.unplayedCount)} von ${fmt.number(p.episodeCount)} ungehört`,
            meta: fmt.durationRack(p.duration),
          }))
        )}
      </section>`,
    // The progress bars get their width here, not from an inline style: the CSP
    // is style-src 'self' and would drop it.
    after: paintProgress,
  };
}

export async function podcast(params, ctx) {
  const sort = episodeSort(params, ctx);
  const { podcast: data } = await api.podcast(params.id, sort);

  // "Weiterhören" is the button this page exists for: a podcast listener opens
  // a show to carry on, not to start something. Without a half-finished episode
  // it gives way to plain playback of the list as it is sorted.
  const primary = data.resume
    ? `<button type="button" class="btn btn-primary" data-play-episode="${data.resume.id}">
         ${icon('play', 16)} Weiterhören
       </button>`
    : `<button type="button" class="btn btn-primary" data-play-all="view">
         ${icon('play', 16)} Abspielen
       </button>`;

  return {
    title: data.name,
    tracks: data.episodes,
    html: `${detailHead({
      label: 'Podcast',
      title: data.name,
      artHtml: art(data.cover, data.name),
      zoom: data.cover,
      meta: facts([
        fmt.plural(data.episodeCount, 'Folge', 'Folgen'),
        `${fmt.number(data.unplayedCount)} ungehört`,
        fmt.durationLong(data.duration),
        data.latest ? `zuletzt ${fmt.releaseDate(data.latest)}` : '',
      ]),
      actions: primary,
    })}
      ${data.description ? `<p class="podcast-note">${esc(data.description)}</p>` : ''}
      ${
        data.resume
          ? `<p class="podcast-resume">Angefangen: <strong>${esc(data.resume.title)}</strong> -
             noch ${fmt.duration(Math.max(0, data.resume.duration - data.resume.position))}</p>`
          : ''
      }
      <section class="section">
        <div class="section-head">
          <h2>Folgen</h2>
          ${sortSwitch(data.sort)}
        </div>
        ${episodeList(data.episodes)}
      </section>`,
    // The order is not a place in the history, it is the same page read the
    // other way round - so the router replaces instead of pushing, exactly like
    // the album sort.
    after(root, ctx2) {
      paintProgress(root);
      root.querySelectorAll('[data-episode-sort]').forEach((button) => {
        button.addEventListener('click', () => {
          const value = button.dataset.episodeSort;
          ctx2.setPref('episodeSort', value);
          ctx2.navigate(`/podcasts/${params.id}?sort=${value}`, { replace: true });
        });
      });
    },
  };
}

// --- Spoken word: audiobooks and radio plays ---------------------------------
// A book is one thing: its files are never drawn, you open it and carry on like a paper one.
// Radio plays are the same pages with other words (SPOKEN), written once so nothing is kept
// twice. The one real difference: a play has a cast, so it gets no "Gesprochen von".

const SPOKEN = {
  book: {
    base: '/audiobooks',
    api: 'audiobooks',
    plural: 'Hörbücher',
    label: 'Hörbuch',
    one: 'Buch',
    many: 'Bücher',
    section: 'Bücher',
    envVar: 'AUDIOBOOK_DIR',
    emptyTitle: 'Noch keine Hörbücher gefunden',
    emptyText:
      'Sonorus liest den Ordner, den du unter AUDIOBOOK_DIR eingehängt hast - ein Ordner je Autor, darin ein Ordner je Buch, darin die Dateien. Starte einen Scan, sobald dort etwas liegt.',
  },
  drama: {
    base: '/audiodramas',
    api: 'audiodramas',
    plural: 'Hörspiele',
    label: 'Hörspiel',
    one: 'Hörspiel',
    many: 'Hörspiele',
    section: 'Hörspiele',
    envVar: 'AUDIODRAMA_DIR',
    emptyTitle: 'Noch keine Hörspiele gefunden',
    emptyText:
      'Sonorus liest den Ordner, den du unter AUDIODRAMA_DIR eingehängt hast - ein Ordner je Autor, darin ein Ordner je Hörspiel, darin die Dateien. Starte einen Scan, sobald dort etwas liegt.',
  },
};

// What a book says about itself in a grid or a list: who wrote it, and how much
// of it is left. The remaining time is the only number worth the space - the
// total length says the same thing every time you look.
function bookSub(b) {
  if (b.finished) return `${b.author} · gehört`;
  if (b.started) return `${b.author} · noch ${fmt.durationRack(Math.max(0, b.duration - b.elapsed))}`;
  return `${b.author} · ${fmt.durationRack(b.duration)}`;
}

// The kind travels with the row from the server, so a card in the search
// results links into the right library without the caller having to say which.
const bookItem = (b, words = SPOKEN[b.kind] || SPOKEN.book) => ({
  href: `${words.base}/books/${b.id}`,
  cover: b.cover,
  title: b.title,
  sub: bookSub(b),
  find: b.author,
  meta: fmt.durationRack(b.duration),
});

async function spokenIndex(ctx, kind) {
  const words = SPOKEN[kind];
  const data = await api.spoken(words.api);
  const view = collectionView(ctx, words.api);
  const s = data.stats;

  if (!data.authors.length) {
    return {
      title: words.plural,
      html: `${pageHead('Bibliothek', words.plural, '')}
        ${empty(
          words.emptyTitle,
          words.emptyText,
          '<a href="/settings" class="btn btn-primary" data-link>Zu den Einstellungen</a>'
        )}`,
    };
  }

  return {
    title: words.plural,
    html: `${pageHead(
      'Bibliothek',
      words.plural,
      facts([
        fmt.plural(s.authors, 'Autor', 'Autoren'),
        fmt.plural(s.books, words.one, words.many),
        fmt.durationLong(s.duration),
      ]),
      viewSwitch(words.api, view)
    )}
      ${
        data.continue.length
          ? `<section class="section">
              <div class="section-head"><h2>Weiterhören</h2></div>
              <div class="grid row">${data.continue.map((b) => card(bookItem(b, words))).join('')}</div>
            </section>`
          : ''
      }
      <section class="section">
        <div class="section-head"><h2>Autoren</h2></div>
        ${collection(
          view,
          data.authors.map((a) => ({
            href: `${words.base}/authors/${a.id}`,
            cover: a.cover,
            title: a.name,
            sub: fmt.plural(a.bookCount, words.one, words.many),
            meta: fmt.durationRack(a.duration),
            round: true,
          }))
        )}
      </section>`,
  };
}

async function spokenAuthor(params, kind) {
  const words = SPOKEN[kind];
  const { author: data } = await api.spokenAuthor(words.api, params.id);
  const total = data.books.reduce((sum, b) => sum + b.duration, 0);

  return {
    title: data.name,
    html: `${detailHead({
      label: 'Autor',
      title: data.name,
      round: true,
      artHtml: art(data.cover, data.name),
      zoom: data.cover,
      meta: facts([
        fmt.plural(data.books.length, words.one, words.many),
        fmt.durationLong(total),
      ]),
      actions: `<button type="button" class="btn btn-ghost"
          data-edit-author="${data.id}" data-kind="${words.api}">
          ${icon('edit', 16)} Bearbeiten
        </button>`,
    })}
      <section class="section">
        <div class="section-head"><h2>${words.section}</h2></div>
        <div class="grid">${data.books.map((b) => card(bookItem(b, words))).join('')}</div>
      </section>`,
  };
}

async function spokenBook(params, kind) {
  const words = SPOKEN[kind];
  const { book } = await api.spokenBook(words.api, params.id);
  const percent = book.duration ? Math.min(100, Math.round((book.elapsed / book.duration) * 100)) : 0;

  // One button, because there is one thing to do with a book. It says
  // "Weiterhören" the moment there is something to carry on with.
  const primary = `<button type="button" class="btn btn-primary" data-play-book="${book.id}"
        data-resume-index="${book.resume.index}">
        ${icon('play', 16)} ${book.started && !book.finished ? 'Weiterhören' : 'Abspielen'}
      </button>`;

  const heard = `<button type="button" class="btn btn-ghost" data-book-heard="${book.id}"
        data-kind="${words.api}" data-heard="${book.finished ? '1' : '0'}">
        ${icon(book.finished ? 'refresh' : 'check-circle', 16)}
        ${book.finished ? 'Als ungehört markieren' : 'Als gehört markieren'}
      </button>`;

  return {
    title: book.title,
    // The parts, for the transport - never for the page. Nothing below draws
    // them; they are what the play button hands to the queue.
    tracks: book.parts,
    html: `${detailHead({
      label: words.label,
      title: book.title,
      artHtml: art(book.cover, book.title),
      zoom: book.cover,
      meta: facts([
        book.authorId
          ? `<a href="${words.base}/authors/${book.authorId}" data-link>${esc(book.author)}</a>`
          : esc(book.author),
        // Between the author and the length, because that is the order the
        // question comes in: whose book, who reads it, how long is it. A radio
        // play never gets here - it has a cast, and the server sends none.
        book.narrator ? `Gesprochen von ${esc(book.narrator)}` : '',
        // The one place the full release date is spelled out, the same way an
        // album page spells it out.
        fmt.releaseDate(book.releaseDate),
        fmt.durationLong(book.duration),
        book.finished
          ? 'gehört'
          : book.started
            ? `noch ${fmt.durationLong(book.remaining)}`
            : '',
      ]),
      actions: `${primary}${heard}
        <button type="button" class="btn btn-ghost" data-edit-book="${book.id}" data-kind="${words.api}">
          ${icon('edit', 16)} Bearbeiten
        </button>`,
    })}
      ${
        book.started && !book.finished
          ? `<div class="book-progress">
              <div class="book-bar"><span data-progress="${percent}"></span></div>
              <p class="book-place">${fmt.durationLong(book.elapsed)} von ${fmt.durationLong(book.duration)} · ${percent} %</p>
             </div>`
          : ''
      }`,
    after: paintProgress,
  };
}

export const audiobooks = (_params, ctx) => spokenIndex(ctx, 'book');
export const bookAuthor = (params) => spokenAuthor(params, 'book');
export const audiobook = (params) => spokenBook(params, 'book');
export const audiodramas = (_params, ctx) => spokenIndex(ctx, 'drama');
export const dramaAuthor = (params) => spokenAuthor(params, 'drama');
export const audiodrama = (params) => spokenBook(params, 'drama');

// --- E-Books ------------------------------------------------------------------

// The spoken word's three pages (authors, one author, one book), plus the reader in
// reading.js that makes this a reading app rather than a catalogue.

// What a book says about itself in a grid: who wrote it, and how far in.
function ebookSub(b) {
  if (b.progress.finished) return `${b.author} · gelesen`;
  if (b.progress.started) {
    return `${b.author} · noch ${Math.max(0, Math.round((1 - b.progress.read) * 100))} %`;
  }
  return `${b.author} · ${fmt.plural(b.documents, 'Kapitel', 'Kapitel')}`;
}

const ebookItem = (b) => ({
  href: `/ebooks/books/${b.id}`,
  cover: b.cover,
  title: b.title,
  sub: ebookSub(b),
  find: b.author,
  meta: b.year ? String(b.year) : '',
  portrait: true,
});

export async function ebooks(_params, ctx) {
  const data = await api.ebooks();
  const view = collectionView(ctx, 'ebooks');

  if (!data.authors.length) {
    return {
      title: 'E-Books',
      html: `${pageHead('Bibliothek', 'E-Books', '')}
        ${empty(
          'Noch keine E-Books gefunden',
          'Sonorus liest den Ordner, den du unter EBOOK_DIR eingehängt hast - ein Ordner je Autor, darin ein Ordner je Buch, darin die EPUB-Datei. Starte einen Scan, sobald dort etwas liegt.',
          '<a href="/settings" class="btn btn-primary" data-link>Zu den Einstellungen</a>'
        )}`,
    };
  }

  return {
    title: 'E-Books',
    html: `${pageHead(
      'Bibliothek',
      'E-Books',
      facts([
        fmt.plural(data.stats.authors, 'Autor', 'Autoren'),
        fmt.plural(data.stats.books, 'Buch', 'Bücher'),
      ]),
      viewSwitch('ebooks', view)
    )}
      ${
        data.continue.length
          ? `<section class="section">
              <div class="section-head"><h2>Weiterlesen</h2></div>
              <div class="grid row">${data.continue.map((b) => card(ebookItem(b))).join('')}</div>
            </section>`
          : ''
      }
      <section class="section">
        <div class="section-head"><h2>Autoren</h2></div>
        ${collection(
          view,
          data.authors.map((a) => ({
            href: `/ebooks/authors/${a.id}`,
            cover: a.cover,
            title: a.name,
            sub: fmt.plural(a.bookCount, 'Buch', 'Bücher'),
            round: true,
          }))
        )}
      </section>`,
  };
}

export async function ebookAuthor(params) {
  const { author: data } = await api.ebookAuthor(params.id);
  return {
    title: data.name,
    html: `${detailHead({
      label: 'Autor',
      title: data.name,
      round: true,
      artHtml: art(data.cover, data.name),
      zoom: data.cover,
      meta: facts([fmt.plural(data.books.length, 'Buch', 'Bücher')]),
      // The same picture the spoken word's authors have, and literally the same
      // author: both shelves read the `authors` table.
      actions: `<button type="button" class="btn btn-ghost"
          data-edit-author="${data.id}" data-kind="ebooks">
          ${icon('edit', 16)} Bearbeiten
        </button>`,
    })}
      <section class="section">
        <div class="section-head"><h2>Bücher</h2></div>
        <div class="grid">${data.books.map((b) => card(ebookItem(b))).join('')}</div>
      </section>`,
  };
}

export async function ebook(params) {
  const { book } = await api.ebook(params.id);
  const read = Math.round((book.progress.read || 0) * 100);

  return {
    title: book.title,
    html: `${detailHead({
      label: 'E-Book',
      title: book.title,
      portrait: true,
      artHtml: art(book.cover, book.title),
      zoom: book.cover,
      meta: facts([
        book.authorId
          ? `<a href="/ebooks/authors/${book.authorId}" data-link>${esc(book.author)}</a>`
          : esc(book.author),
        book.publisher ? esc(book.publisher) : '',
        book.year ? String(book.year) : '',
        fmt.plural(book.documents, 'Kapitel', 'Kapitel'),
        book.progress.finished ? 'gelesen' : book.progress.started ? `${read} % gelesen` : '',
      ]),
      actions: `<a class="btn btn-primary" href="/ebooks/books/${book.id}/read" data-link>
          ${icon('book-open', 16)} ${book.progress.started && !book.progress.finished ? 'Weiterlesen' : 'Lesen'}
        </a>
        <button type="button" class="btn btn-ghost" data-ebook-read="${book.id}"
          data-done="${book.progress.finished ? '1' : '0'}">
          ${icon(book.progress.finished ? 'refresh' : 'check-circle', 16)}
          ${book.progress.finished ? 'Als ungelesen markieren' : 'Als gelesen markieren'}
        </button>
        <button type="button" class="btn btn-ghost" data-edit-ebook="${book.id}">
          ${icon('edit', 16)} Bearbeiten
        </button>`,
    })}
      ${
        book.progress.started && !book.progress.finished
          ? `<div class="book-progress">
              <div class="book-bar"><span data-progress="${read}"></span></div>
              <p class="book-place">${read} % gelesen</p>
             </div>`
          : ''
      }
      ${
        book.description
          ? `<section class="section">
              <div class="section-head"><h2>Klappentext</h2></div>
              <p class="prose">${esc(book.description)}</p>
            </section>`
          : ''
      }`,
    after: paintProgress,
  };
}

/**
 * A page rather than a dialog: it wants the whole window, and a book you can link to is a
 * book you can come back to.
 */
export async function reader(params) {
  const { book } = await api.ebook(params.id);
  return {
    title: book.title,
    full: true,
    html: readerHtml(book),
    after: (root) => mountReader(root, book),
  };
}

// --- Genres -----------------------------------------------------------------

export async function genres(_params, ctx) {
  const { genres: list } = await api.genres();
  const view = collectionView(ctx, 'genres');
  return {
    title: 'Genres',
    favorites: favoriteState('genres', list),
    html: `${pageHead(
      'Bibliothek',
      'Genres',
      fmt.plural(list.length, 'Genre', 'Genres'),
      viewSwitch('genres', view)
    )}
      ${
        list.length
          ? withFavorites(
              view,
              // The same artwork the genre's own page carries, so the list and
              // the page it leads to introduce it the same way.
              list.map((g) => ({
                href: `/genres/${g.id}`,
                covers: g.covers,
                title: g.name,
                sub: fmt.plural(g.trackCount, 'Song', 'Songs'),
                playAction: `data-play-genre="${g.id}"`,
                favorite: g.favorite,
              })),
              'Alle Genres'
            )
          : empty('Keine Genres', 'Deine Dateien tragen noch keine Genre-Tags.')
      }`,
  };
}

export async function genre(params) {
  const ids = [...new Set(String(params.ids).split(',').map(Number))].filter((n) => n > 0);
  const { genre: data } = await api.genre(ids.join(','));
  const total = data.tracks.reduce((sum, t) => sum + t.duration, 0);
  const label = joinAnd(data.names);

  return {
    title: label,
    tracks: data.tracks,
    // The same head an album gets: a genre is a collection you put on, so it
    // is introduced like one, with the artwork of the records it is made of.
    html: `${detailHead({
      label: data.names.length > 1 ? 'Genres' : 'Genre',
      title: label,
      artHtml: mosaic(data.tracks, label),
      meta: facts([fmt.plural(data.tracks.length, 'Song', 'Songs'), fmt.durationLong(total)]),
      actions: `${data.tracks.length ? playActions('view') : ''}
        ${data.ids.length === 1 ? favoriteButton('genres', data.id, data.favorite) : ''}`,
    })}
      ${data.tracks.length ? trackList(data.tracks) : empty('Nichts in dieser Auswahl', 'In diesem Genre ist gerade kein Song.')}`,
  };
}

// --- Star playlists ---------------------------------------------------------

// "4 und 5 Sterne" is one list, so it needs one name.
function joinAnd(parts) {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} und ${parts[parts.length - 1]}`;
}

export function starSelectionLabel(values) {
  const rated = values.filter((v) => v > 0).sort((a, b) => a - b);
  const parts = [];
  if (rated.length) {
    parts.push(`${joinAnd(rated.map(String))} ${rated.length === 1 && rated[0] === 1 ? 'Stern' : 'Sterne'}`);
  }
  if (values.includes(0)) parts.push('Nicht bewertet');
  return joinAnd(parts);
}

// The last selected rating cannot be switched off: an empty list would show nothing. `base`
// (read back by app.js) serves star playlists and one artist alike; `available` hides absent
// ratings, but a selected one stays so a hand-typed address keeps its switch.
function starPicker(values, { base = '/stars', available = null } = {}) {
  const chip = (value, content, label) => {
    const on = values.includes(value);
    const rest = on ? values.filter((v) => v !== value) : [...values, value];
    const target = (rest.length ? rest : [value]).sort((a, b) => b - a).join(',');
    return `<button type="button" class="chip${on ? ' active' : ''}" data-stars="${target}"
              aria-pressed="${on}" title="${esc(label)}">${content}</button>`;
  };
  const show = (value) => !available || available.includes(value) || values.includes(value);

  return `<div class="chip-row" role="group" aria-label="Bewertungen kombinieren" data-star-base="${base}">
      ${[5, 4, 3, 2, 1]
        .filter(show)
        .map((n) => chip(n, `<span class="num">${n}</span>${icon('star', 13)}`, `${n} ${n === 1 ? 'Stern' : 'Sterne'}`))
        .join('')}
      ${show(0) ? chip(0, 'Nicht bewertet', 'Nicht bewertet') : ''}
    </div>`;
}

// The ratings an artist actually has, best first, 0 for "Nicht bewertet". Taken
// from the tracks the artist page already carries, so the switches cost no
// second request - and a switch that would lead to an empty list is not drawn.
function ratingsOf(tracks) {
  const present = new Set(tracks.map((t) => t.stars || 0));
  return [5, 4, 3, 2, 1, 0].filter((n) => present.has(n));
}

export async function starred(params) {
  const values = [...new Set(String(params.stars).split(',').map(Number))].filter((n) => n >= 0 && n <= 5);
  const { tracks: list } = await api.starred(values.join(','));
  const label = starSelectionLabel(values);
  const total = list.reduce((sum, t) => sum + t.duration, 0);
  const only = values.length === 1 ? values[0] : null;

  return {
    title: label,
    tracks: list,
    // Headed like any playlist, with the covers of its first four albums.
    html: `${detailHead({
      label: 'Automatische Playlist',
      title: label,
      artHtml: mosaic(list, label),
      meta: facts([fmt.plural(list.length, 'Song', 'Songs'), list.length ? fmt.durationLong(total) : '']),
      actions: list.length ? playActions('view') : '',
    })}
      ${starPicker(values)}
      ${
        list.length
          ? trackList(list)
          : empty(
              only === null
                ? 'Zu dieser Auswahl gibt es nichts'
                : only === 0
                  ? 'Alles bewertet'
                  : `Noch nichts mit ${label} bewertet`,
              only === null
                ? 'Nimm eine Bewertung dazu oder wieder heraus.'
                : only === 0
                  ? 'Jeder Song in deiner Bibliothek hat eine Bewertung. Neue Songs tauchen hier automatisch auf.'
                  : 'Bewerte einen Song über die Sterne in der Titelliste oder unten im Player. Diese Playlist füllt sich dann von selbst.'
            )
      }`,
  };
}

// Filtered here, not in a query of its own: the artist request returns every track anyway,
// and this keeps the artist page's order. Missing files stay out, as on the artist page.
export async function artistStarred(params) {
  const values = [...new Set(String(params.stars).split(',').map(Number))].filter((n) => n >= 0 && n <= 5);
  const { artist: data } = await api.artist(params.id);
  const list = data.tracks.filter((t) => values.includes(t.stars || 0));
  const label = starSelectionLabel(values);
  const total = list.reduce((sum, t) => sum + t.duration, 0);

  return {
    title: `${data.name} · ${label}`,
    tracks: list,
    html: `${detailHead({
      label: 'Bewertung',
      title: label,
      artHtml: mosaic(list, label),
      meta: facts([
        `<a href="/artists/${data.id}" data-link>${esc(data.name)}</a>`,
        fmt.plural(list.length, 'Song', 'Songs'),
        list.length ? fmt.durationLong(total) : '',
      ]),
      actions: list.length ? playActions('view') : '',
    })}
      ${starPicker(values, { base: `/artists/${data.id}/stars`, available: ratingsOf(data.tracks) })}
      ${
        list.length
          ? trackList(list)
          : empty('Nichts in dieser Auswahl', 'Nimm eine Bewertung dazu oder wieder heraus.')
      }`,
  };
}

// --- Playlist ---------------------------------------------------------------

export async function playlist(params, ctx) {
  const order = { sort: params.get('sort') || '', dir: params.get('dir') || '' };
  const data = await api.playlist(params.id, order);
  if (data.playlist.dynamic) return dynamicPlaylist(data, order, ctx);
  const list = data.tracks;
  const total = list.reduce((sum, t) => sum + t.duration, 0);

  return {
    title: data.playlist.name,
    tracks: list,
    playlistId: data.playlist.id,
    html: `${detailHead({
      label: 'Playlist',
      title: data.playlist.name,
      artHtml: mosaic(list, data.playlist.name),
      meta: facts([fmt.plural(list.length, 'Song', 'Songs'), list.length ? fmt.durationLong(total) : '']),
      actions: `${list.length ? playActions('view') : ''}
        <button type="button" class="btn btn-ghost${data.playlist.pinned ? ' is-pinned' : ''}"
          data-pin-playlist="${data.playlist.id}" aria-pressed="${!!data.playlist.pinned}">
          ${icon('pin', 16)} ${data.playlist.pinned ? 'Angepinnt' : 'Anpinnen'}
        </button>
        <button type="button" class="btn btn-ghost" data-rename-playlist="${data.playlist.id}">${icon('edit', 16)} Umbenennen</button>
        <button type="button" class="btn btn-quiet" data-delete-playlist="${data.playlist.id}">${icon('trash', 16)} Löschen</button>`,
    })}
      ${
        list.length
          ? trackList(list, { draggable: true })
          : empty(
              'Diese Playlist ist noch leer',
              'Füge Songs über das Menü rechts in einer Titelliste hinzu, oder importiere eine CSV-Datei in den Einstellungen.'
            )
      }`,
  };
}

// --- Dynamic playlists -------------------------------------------------------
// The songs are whatever passes the filters on the right, asked for again on
// every change. A new list lives for a day unless it is kept ("Speichern").

const DYN_SECTIONS = [
  ['genres', 'Genres', 'Genre suchen'],
  ['decades', 'Jahr', ''],
  ['artists', 'Interpreten', 'Interpret suchen'],
  ['albums', 'Alben', 'Album suchen'],
  ['stars', 'Bewertung', ''],
];
const DAY_MS = 24 * 60 * 60 * 1000;

// What is folded, per browser: it says how this screen is laid out, not what
// the list holds, so it has no business on the server.
function dynFolds() {
  try {
    return JSON.parse(localStorage.getItem('sonorus-dyn-folds') || '{}') || {};
  } catch {
    return {};
  }
}

function saveDynFolds(folds) {
  try {
    localStorage.setItem('sonorus-dyn-folds', JSON.stringify(folds));
  } catch {
    // a private window keeps it for this page only
  }
}

const foldText = (text) => String(text).toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
const rangeText = ([a, b]) => (a === b ? String(a) : `${a}-${b}`);

function clockText(ms) {
  const s = Math.floor(ms / 1000);
  return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
}

function dynState(rules, options) {
  const state = { ranges: (rules.ranges || []).map((r) => [...r]) };
  for (const [key] of DYN_SECTIONS) {
    state[key] = new Set(rules[key] === 'all' ? options[key].map((o) => o.id) : rules[key]);
  }
  return state;
}

function dynPayload(state, options) {
  const out = { ranges: state.ranges };
  for (const [key] of DYN_SECTIONS) {
    const all = options[key].every((o) => state[key].has(o.id));
    out[key] = all ? 'all' : [...state[key]];
  }
  return out;
}

const isAll = (key, state, options) => options[key].every((o) => state[key].has(o.id));

function starsSummary(on) {
  const nums = [...on].filter((n) => n > 0).sort((a, b) => a - b);
  const parts = [];
  if (nums.length === 1) parts.push(nums[0] === 1 ? '1 Stern' : `${nums[0]} Sterne`);
  else if (nums.length > 1) {
    const run = nums[nums.length - 1] - nums[0] + 1 === nums.length;
    parts.push(run ? `${nums[0]}-${nums[nums.length - 1]} Sterne` : `${nums.join(', ')} Sterne`);
  }
  if (on.has(0)) parts.push('unbewertet');
  return parts.join(', ') || 'keine';
}

// The line next to each section title, so a folded one still says what it does.
function dynSummary(key, state, options) {
  const all = options[key];
  const on = state[key];
  if (isAll(key, state, options)) return { text: 'alle', set: false };
  if (key === 'decades') {
    const names = all.filter((o) => on.has(o.id)).map((o) => o.name);
    const parts = [...(names.length <= 3 ? names : [`${names.length} Jahrzehnte`]), ...state.ranges.map(rangeText)];
    return { text: parts.join(', ') || 'keine', set: true };
  }
  if (key === 'stars') return { text: starsSummary(on), set: true };
  const onNames = all.filter((o) => on.has(o.id)).map((o) => o.name);
  if (!onNames.length) return { text: 'keine', set: true };
  if (onNames.length <= 2) return { text: onNames.join(', '), set: true };
  const off = all.filter((o) => !on.has(o.id)).map((o) => o.name);
  if (off.length <= 2) return { text: `ohne ${off.join(', ')}`, set: true };
  return { text: `${onNames.length} von ${all.length}`, set: true };
}

const dynActive = (state, options) => DYN_SECTIONS.filter(([key]) => !isAll(key, state, options)).length;

function dynOption(key, o, on) {
  const sub = key === 'albums' ? [o.artist, o.year].filter(Boolean).join(' · ') : '';
  return `<label class="dyn-opt" data-dyn-text="${esc(foldText(`${o.name} ${o.artist || ''}`))}">
      <input type="checkbox" data-dyn-pick="${key}" value="${o.id}"${on ? ' checked' : ''} />
      <span class="dyn-opt-text"><span class="dyn-opt-name">${esc(o.name)}</span>${
        sub ? `<span class="dyn-opt-sub">${esc(sub)}</span>` : ''
      }</span>
    </label>`;
}

function dynRangeChips(ranges) {
  return ranges
    .map(
      (r, i) => `<span class="dyn-range num">${rangeText(r)}<button type="button" data-dyn-range-remove="${i}"
          aria-label="Bereich ${rangeText(r)} entfernen">${icon('x', 12)}</button></span>`
    )
    .join('');
}

function dynYearBody(state, options) {
  return `<div class="dyn-chips">${options.decades
      .map((d) => {
        const on = state.decades.has(d.id);
        return `<button type="button" class="chip${on ? ' active' : ''}" data-dyn-decade="${d.id}" aria-pressed="${on}">${esc(d.name)}</button>`;
      })
      .join('')}</div>
    <span class="dyn-minor">Eigene Bereiche</span>
    <div class="dyn-chips" data-dyn-ranges>${dynRangeChips(state.ranges)}</div>
    <form class="dyn-range-add" data-dyn-range-form>
      <input type="text" name="from" inputmode="numeric" maxlength="4" placeholder="2008" aria-label="Von Jahr" />
      <span>bis</span>
      <input type="text" name="to" inputmode="numeric" maxlength="4" placeholder="2012" aria-label="Bis Jahr" />
      <button type="submit" class="icon-btn icon-btn-sm" aria-label="Bereich hinzufügen" title="Bereich hinzufügen">${icon('plus', 15)}</button>
    </form>`;
}

// The side that makes the filter goes first: the few ticked ones of "only
// these", the few unticked ones of "all but these". Decided once per render,
// so a row never jumps away from under the pointer.
function dynOrder(key, state, options) {
  const all = options[key];
  const on = all.filter((o) => state[key].has(o.id));
  const off = all.filter((o) => !state[key].has(o.id));
  if (!off.length || key === 'stars') return all;
  return on.length <= off.length ? [...on, ...off] : [...off, ...on];
}

function dynSection([key, label, placeholder], state, options, folded) {
  const { text, set } = dynSummary(key, state, options);
  const list = key !== 'decades';
  const body =
    key === 'decades'
      ? dynYearBody(state, options)
      : `${placeholder ? `<input type="search" class="dyn-search" data-dyn-search="${key}" placeholder="${placeholder}" aria-label="${placeholder}" />` : ''}
        <div class="dyn-opts${key === 'stars' ? ' short' : ''}">${dynOrder(key, state, options).map((o) => dynOption(key, o, state[key].has(o.id))).join('')}</div>`;
  return `<section class="dyn-sec${folded ? '' : ' open'}" data-dyn-sec="${key}">
      <div class="dyn-sec-head">
        <button type="button" class="dyn-sec-toggle" data-dyn-toggle="${key}" aria-expanded="${!folded}">
          <span class="dyn-caret">${icon('chevron-down', 15)}</span>
          <span class="dyn-sec-name">${label}</span>
          <span class="dyn-sum${set ? ' set' : ''}" data-dyn-sum="${key}">${esc(text)}</span>
        </button>
      </div>
      <div class="dyn-sec-body">
        <div class="dyn-bulk">
          <button type="button" class="dyn-link" data-dyn-all="${key}">Alle</button>
          <button type="button" class="dyn-link" data-dyn-none="${key}">Keine</button>
          ${list && key !== 'stars' ? `<span class="dyn-count" data-dyn-count="${key}">${state[key].size} von ${options[key].length}</span>` : ''}
        </div>
        ${body}
      </div>
    </section>`;
}

function dynListHtml(list, order) {
  return list.length
    ? trackList(list, { sort: { key: order.sort, dir: order.dir || 'asc' } })
    : empty('Keine Songs', 'Kein Song passt zu diesen Filtern.');
}

function dynFacts(list) {
  const total = list.reduce((sum, t) => sum + t.duration, 0);
  return facts([fmt.plural(list.length, 'Song', 'Songs'), list.length ? fmt.durationLong(total) : '']);
}

async function dynamicPlaylist(data, order, ctx) {
  const options = await api.dynamicOptions();
  const p = data.playlist;
  const list = data.tracks;
  const state = dynState(p.rules, options);
  const folds = dynFolds();
  const temporary = !!p.expiresAt;
  const active = dynActive(state, options);

  return {
    title: p.name,
    tracks: list,
    html: `<div class="detail-head dyn-head">
        <div class="detail-art" data-dyn-art>${mosaic(list, p.name)}</div>
        <div class="detail-text">
          <span class="rack-label">${temporary ? 'Dynamische Playlist' : 'Playlist · dynamisch'}</span>
          <h1 data-dyn-title>${esc(p.name)}</h1>
          <div class="detail-facts" data-dyn-facts>${dynFacts(list)}</div>
          <div class="detail-actions">
            ${playActions('view')}
            <button type="button" class="btn btn-ghost" data-rename-playlist="${p.id}">${icon('edit', 16)} Bearbeiten</button>
            ${
              temporary
                ? `<button type="button" class="btn btn-ghost" data-keep-playlist="${p.id}">${icon('save', 16)} Speichern</button>`
                : `<button type="button" class="btn btn-ghost${p.pinned ? ' is-pinned' : ''}" data-pin-playlist="${p.id}"
                    aria-pressed="${!!p.pinned}">${icon('pin', 16)} ${p.pinned ? 'Angepinnt' : 'Anpinnen'}</button>`
            }
            <button type="button" class="btn btn-quiet" data-delete-playlist="${p.id}">${icon('trash', 16)} Löschen</button>
          </div>
        </div>
        ${
          temporary
            ? `<div class="dyn-timer">
                <div class="dyn-ring" data-dyn-ring><div class="dyn-ring-inner">
                  <span class="num" data-dyn-clock>${clockText(Math.max(0, Date.parse(p.expiresAt) - Date.now()))}</span><small>übrig</small>
                </div></div>
                <button type="button" class="btn btn-quiet btn-sm" data-extend-playlist="${p.id}">Verlängern</button>
              </div>`
            : ''
        }
      </div>
      <div class="dyn-body${folds.panel ? ' panel-folded' : ''}" data-dyn-body>
        <div class="dyn-list" data-dyn-list data-sort-local="${esc(order.sort)}:${esc(order.dir)}">${dynListHtml(list, order)}</div>
        <aside class="dyn-panel" aria-label="Filter">
          <div class="dyn-panel-head">
            <span class="rack-label">Filter</span>
            <button type="button" class="icon-btn icon-btn-sm" data-dyn-fold-panel aria-label="Filter einklappen" title="Filter einklappen">${icon('chevron-right', 16)}</button>
          </div>
          ${DYN_SECTIONS.map((sec) => dynSection(sec, state, options, folds[sec[0]] !== false)).join('')}
        </aside>
        <button type="button" class="dyn-rail" data-dyn-fold-panel aria-label="Filter ausklappen" title="Filter ausklappen">
          ${icon('sliders', 18)}<span class="dyn-badge num" data-dyn-badge${active ? '' : ' hidden'}>${active}</span>
        </button>
      </div>`,
    after: (root) => wireDynamic(root, { playlist: p, options, state, order, ctx, folds }),
  };
}

function wireDynamic(root, { playlist, options, state, order, ctx, folds }) {
  const $ = (sel) => root.querySelector(sel);
  const ac = new AbortController();
  const on = (type, fn) => root.addEventListener(type, fn, { signal: ac.signal });
  let pending = null;
  let seq = 0;
  let ticking = null;
  let live = true;

  const paintSummaries = () => {
    for (const [key] of DYN_SECTIONS) {
      const { text, set } = dynSummary(key, state, options);
      const sum = $(`[data-dyn-sum="${key}"]`);
      sum.textContent = text;
      sum.classList.toggle('set', set);
      const count = $(`[data-dyn-count="${key}"]`);
      if (count) count.textContent = `${state[key].size} von ${options[key].length}`;
    }
    const badge = $('[data-dyn-badge]');
    const active = dynActive(state, options);
    badge.textContent = active;
    badge.hidden = !active;
  };

  const apply = ({ playlist: p, tracks, tree }) => {
    $('[data-dyn-title]').textContent = p.name;
    const site = document.title.lastIndexOf(' · ');
    document.title = site < 0 ? p.name : `${p.name}${document.title.slice(site)}`;
    $('[data-dyn-facts]').innerHTML = dynFacts(tracks);
    $('[data-dyn-art]').innerHTML = mosaic(tracks, p.name);
    $('[data-dyn-list]').innerHTML = dynListHtml(tracks, order);
    ctx.setTracks(tracks);
    ctx.setPlaylists(tree);
  };

  const send = () => api.setPlaylistRules(playlist.id, dynPayload(state, options), order);

  // A burst of clicks is one request, and only the newest answer is drawn.
  const changed = () => {
    paintSummaries();
    clearTimeout(pending);
    pending = setTimeout(async () => {
      pending = null;
      const mine = (seq += 1);
      try {
        const res = await send();
        if (!live) ctx.setPlaylists(res.tree); // the page under #content is another one by now
        else if (mine === seq) apply(res);
      } catch (err) {
        toast(errorText(err), 'err');
      }
    }, 350);
  };

  const paintChecks = (key) => {
    root.querySelectorAll(`[data-dyn-pick="${key}"]`).forEach((box) => {
      box.checked = state[key].has(Number(box.value));
    });
  };

  const paintYear = () => {
    root.querySelectorAll('[data-dyn-decade]').forEach((chip) => {
      const onNow = state.decades.has(Number(chip.dataset.dynDecade));
      chip.classList.toggle('active', onNow);
      chip.setAttribute('aria-pressed', String(onNow));
    });
    $('[data-dyn-ranges]').innerHTML = dynRangeChips(state.ranges);
  };

  // With a search typed, "Alle" and "Keine" mean what the search shows.
  const visibleIds = (key) => {
    const search = $(`[data-dyn-search="${key}"]`);
    if (!search || !search.value.trim()) return options[key].map((o) => o.id);
    return [...root.querySelectorAll(`[data-dyn-pick="${key}"]`)]
      .filter((box) => !box.closest('.dyn-opt').hidden)
      .map((box) => Number(box.value));
  };

  on('change', (e) => {
    const box = e.target.closest('[data-dyn-pick]');
    if (!box) return;
    const key = box.dataset.dynPick;
    if (box.checked) state[key].add(Number(box.value));
    else state[key].delete(Number(box.value));
    changed();
  });

  on('input', (e) => {
    const field = e.target.closest('[data-dyn-search]');
    if (!field) return;
    const q = foldText(field.value.trim());
    field.closest('.dyn-sec').querySelectorAll('.dyn-opt').forEach((row) => {
      row.hidden = !!q && !row.dataset.dynText.includes(q);
    });
  });

  on('submit', (e) => {
    const form = e.target.closest('[data-dyn-range-form]');
    if (!form) return;
    e.preventDefault();
    const a = Number.parseInt(form.elements.from.value, 10);
    const b = Number.parseInt(form.elements.to.value || form.elements.from.value, 10);
    if (!(a >= 1000 && a <= 2999 && b >= 1000 && b <= 2999)) {
      toast('Bitte zwei Jahreszahlen wie 2008 und 2012 eingeben.', 'err');
      return;
    }
    // A range on top of every decade would change nothing, so it replaces them.
    if (isAll('decades', state, options)) state.decades.clear();
    state.ranges.push([Math.min(a, b), Math.max(a, b)]);
    form.reset();
    paintYear();
    changed();
  });

  on('click', (e) => {
    const t = e.target;
    const toggle = t.closest('[data-dyn-toggle]');
    if (toggle) {
      const key = toggle.dataset.dynToggle;
      const open = toggle.closest('.dyn-sec').classList.toggle('open');
      toggle.setAttribute('aria-expanded', String(open));
      folds[key] = !open;
      saveDynFolds(folds);
      return;
    }
    if (t.closest('[data-dyn-fold-panel]')) {
      folds.panel = $('[data-dyn-body]').classList.toggle('panel-folded');
      saveDynFolds(folds);
      return;
    }
    const decade = t.closest('[data-dyn-decade]');
    if (decade) {
      const id = Number(decade.dataset.dynDecade);
      if (state.decades.has(id)) state.decades.delete(id);
      else state.decades.add(id);
      paintYear();
      changed();
      return;
    }
    const remove = t.closest('[data-dyn-range-remove]');
    if (remove) {
      state.ranges.splice(Number(remove.dataset.dynRangeRemove), 1);
      paintYear();
      changed();
      return;
    }
    const all = t.closest('[data-dyn-all]');
    const none = t.closest('[data-dyn-none]');
    if (all || none) {
      const key = (all || none).dataset[all ? 'dynAll' : 'dynNone'];
      for (const id of visibleIds(key)) {
        if (all) state[key].add(id);
        else state[key].delete(id);
      }
      if (key === 'decades') {
        state.ranges = [];
        paintYear();
      } else paintChecks(key);
      changed();
    }
  });

  if (playlist.expiresAt) {
    const end = Date.parse(playlist.expiresAt);
    const ring = $('[data-dyn-ring]');
    const clock = $('[data-dyn-clock]');
    const tick = () => {
      const left = Math.max(0, end - Date.now());
      ring.style.setProperty('--p', String(left / DAY_MS));
      clock.textContent = clockText(left);
      if (left) return;
      clearInterval(ticking);
      toast('Die dynamische Playlist ist abgelaufen.');
      ctx.refreshShell();
      ctx.navigate('/');
    };
    tick();
    ticking = setInterval(tick, 1000);
  }

  return () => {
    live = false;
    ac.abort();
    clearInterval(ticking);
    // A change made just before leaving still counts, it only is not drawn.
    if (pending) {
      clearTimeout(pending);
      send()
        .then((res) => ctx.setPlaylists(res.tree))
        .catch(() => {});
    }
  };
}

// --- Search -----------------------------------------------------------------

export async function search(params) {
  const q = params.get('q') || '';
  if (!q.trim()) {
    return { title: 'Suche', html: pageHead('Suche', 'Suche', 'Tippe oben etwas ein.') };
  }
  const data = await api.search(q);
  const episodes = data.episodes || [];
  const books = data.books || [];
  const dramas = data.dramas || [];
  const movies = data.movies || [];
  const shows = data.shows || [];
  const nothing = !data.tracks.length && !data.artists.length && !data.albums.length
    && !episodes.length && !books.length && !dramas.length && !movies.length && !shows.length;
  const videoGrid = (list, base) =>
    `<div class="grid">${list
      .map((t) => card({ href: `/${base}/${t.id}`, cover: t.poster, title: t.title, sub: t.year ? String(t.year) : '', portrait: true }))
      .join('')}</div>`;

  return {
    title: `Suche: ${q}`,
    // Songs first, episodes behind them, in one list - that is what the rows
    // index into. The "Alle abspielen" button under "Songs" carries a limit so
    // it still means the songs and not everything found.
    tracks: data.tracks.concat(episodes),
    html: `${pageHead('Suche', `„${q}“`, nothing ? '' : facts([
      data.artists.length ? fmt.plural(data.artists.length, 'Interpret', 'Interpreten') : '',
      data.albums.length ? fmt.plural(data.albums.length, 'Album', 'Alben') : '',
      data.tracks.length ? fmt.plural(data.tracks.length, 'Song', 'Songs') : '',
      episodes.length ? fmt.plural(episodes.length, 'Folge', 'Folgen') : '',
      books.length ? fmt.plural(books.length, 'Hörbuch', 'Hörbücher') : '',
      dramas.length ? fmt.plural(dramas.length, 'Hörspiel', 'Hörspiele') : '',
      movies.length ? fmt.plural(movies.length, 'Film', 'Filme') : '',
      shows.length ? fmt.plural(shows.length, 'Serie', 'Serien') : '',
    ]))}
      ${
        nothing
          ? empty('Nichts gefunden', `Zu „${q}“ gibt es in deiner Bibliothek keinen Treffer.`)
          : `
        ${
          data.artists.length
            ? `<section class="section"><div class="section-head"><h2>Interpreten</h2></div>
                <div class="grid">${data.artists
                  .slice(0, 12)
                  .map((a) =>
                    card({
                      href: `/artists/${a.id}`,
                      cover: a.cover,
                      covers: a.covers,
                      title: a.name,
                      sub: fmt.plural(a.trackCount, 'Song', 'Songs'),
                      round: true,
                    })
                  )
                  .join('')}</div></section>`
            : ''
        }
        ${
          data.albums.length
            ? `<section class="section"><div class="section-head"><h2>Alben</h2></div>
                <div class="grid">${data.albums
                  .slice(0, 12)
                  .map((a) =>
                    card({
                      href: `/albums/${a.id}`,
                      cover: a.cover,
                      title: a.title,
                      sub: a.artist,
                      playAction: `data-play-album="${a.id}"`,
                    })
                  )
                  .join('')}</div></section>`
            : ''
        }
        ${
          data.tracks.length
            ? `<section class="section"><div class="section-head"><h2>Songs</h2>
                <button type="button" class="btn btn-ghost btn-sm" data-play-all="view"
                  data-play-limit="${data.tracks.length}">${icon('play', 14)} Alle abspielen</button></div>
                ${trackList(data.tracks)}</section>`
            : ''
        }
        ${
          episodes.length
            ? `<section class="section"><div class="section-head"><h2>Podcast-Folgen</h2></div>
                ${episodeList(episodes, { offset: data.tracks.length, showName: true })}</section>`
            : ''
        }
        ${
          books.length
            ? `<section class="section"><div class="section-head"><h2>Hörbücher</h2></div>
                <div class="grid">${books.map((b) => card(bookItem(b))).join('')}</div></section>`
            : ''
        }
        ${
          dramas.length
            ? `<section class="section"><div class="section-head"><h2>Hörspiele</h2></div>
                <div class="grid">${dramas.map((b) => card(bookItem(b))).join('')}</div></section>`
            : ''
        }
        ${movies.length ? `<section class="section"><div class="section-head"><h2>Filme</h2></div>${videoGrid(movies, 'movies')}</section>` : ''}
        ${shows.length ? `<section class="section"><div class="section-head"><h2>Serien</h2></div>${videoGrid(shows, 'shows')}</section>` : ''}`
      }`,
    after: paintProgress,
  };
}

// --- Profile ----------------------------------------------------------------

export async function profile(_params, ctx) {
  const user = ctx.user;
  return {
    title: 'Profil',
    html: `${pageHead('Konto', 'Profil', 'Dein Anzeigename und dein Passwort.')}
      <div class="panel">
        <h2>Anzeigename</h2>
        <p class="panel-hint">So wirst du in Sonorus angezeigt. Der Benutzername (@${esc(user.username)}) bleibt gleich.</p>
        <form id="profile-form">
          <div class="field">
            <label for="pf-name">Anzeigename</label>
            <input type="text" id="pf-name" value="${esc(user.displayName)}" />
          </div>
          <div class="form-actions"><button type="submit" class="btn btn-primary">Speichern</button></div>
        </form>
      </div>
      <div class="panel">
        <h2>Passwort ändern</h2>
        <p class="panel-hint">Nach einer Änderung wirst du auf anderen Geräten abgemeldet.</p>
        <form id="password-form">
          <div class="field">
            <label for="pf-current">Aktuelles Passwort</label>
            <input type="password" id="pf-current" autocomplete="current-password" />
          </div>
          <div class="field-row">
            <div class="field">
              <label for="pf-new">Neues Passwort</label>
              <input type="password" id="pf-new" autocomplete="new-password" />
            </div>
            <div class="field">
              <label for="pf-confirm">Wiederholen</label>
              <input type="password" id="pf-confirm" autocomplete="new-password" />
            </div>
          </div>
          <div class="form-actions"><button type="submit" class="btn btn-primary">Passwort ändern</button></div>
        </form>
      </div>`,
    after(root, ctx2) {
      root.querySelector('#profile-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const res = await api.saveProfile({ displayName: root.querySelector('#pf-name').value });
          ctx2.setUser(res.user);
          toast('Profil gespeichert.');
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });

      root.querySelector('#password-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const current = root.querySelector('#pf-current').value;
        const next = root.querySelector('#pf-new').value;
        const confirm = root.querySelector('#pf-confirm').value;
        if (!next) return toast('Bitte ein neues Passwort eingeben.', 'err');
        if (next !== confirm) return toast('Die beiden Passwörter stimmen nicht überein.', 'err');
        try {
          await api.saveProfile({
            displayName: ctx2.user.displayName,
            currentPassword: current,
            newPassword: next,
          });
          root.querySelector('#password-form').reset();
          toast('Passwort geändert.');
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  };
}
// --- Statistics -------------------------------------------------------------

// The switch picks how wide a period is, the arrows which one. Chart, readout and top lists
// all answer for that period: "Meistgehörte Songs" means this week, "ever" is "Gesamt".

const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

const pad2 = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

// "2026-07-25" -> "25.07.2026". Cut from the string, not parsed into a Date, so
// no timezone can move it to the day before.
const dayLabel = (key) => `${key.slice(8)}.${key.slice(5, 7)}.${key.slice(0, 4)}`;

// A period key ('YYYY', 'YYYY-MM', 'YYYY-MM-DD') as a local Date, built from the pieces:
// `new Date('2026-07-25')` is parsed as UTC midnight and lands on the 24th west of Greenwich.
function keyDate(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

// The bucket key of a week is its Monday; the label is the calendar week.
function isoWeek(day) {
  const d = new Date(`${day}T00:00:00Z`);
  const thursday = new Date(d);
  thursday.setUTCDate(d.getUTCDate() + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round((thursday - firstThursday) / (7 * 86400000));
  return String(week);
}

const monthTitle = (key) => keyDate(key).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });

// `slots` lists every bar of the period: the query returns only what was played, and a
// silent Tuesday is a real zero. All in the browser's timezone, as the server grouped by.
const RANGES = {
  day: {
    label: 'Tage',
    title: (key) =>
      keyDate(key).toLocaleDateString('de-DE', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      }),
    step: (key, by) => {
      const d = keyDate(key);
      d.setDate(d.getDate() + by);
      return isoDay(d);
    },
    slots: () => Array.from({ length: 24 }, (_, h) => pad2(h)),
    slotLabel: (k) => String(Number(k)),
    slotTitle: (k) => `${Number(k)} Uhr`,
  },
  week: {
    label: 'Wochen',
    title: (key) => {
      const end = keyDate(key);
      end.setDate(end.getDate() + 6);
      return `KW ${isoWeek(key)} · ${dayLabel(key).slice(0, 6)} - ${dayLabel(isoDay(end))}`;
    },
    step: (key, by) => {
      const d = keyDate(key);
      d.setDate(d.getDate() + by * 7);
      return isoDay(d);
    },
    slots: (key) =>
      Array.from({ length: 7 }, (_, i) => {
        const d = keyDate(key);
        d.setDate(d.getDate() + i);
        return isoDay(d);
      }),
    slotLabel: (k) => `${WEEKDAYS[(keyDate(k).getDay() + 6) % 7]} ${k.slice(8)}.`,
    slotTitle: dayLabel,
  },
  month: {
    label: 'Monate',
    // Stepping from the first of the month, so a 31st does not skip a short one.
    title: monthTitle,
    step: (key, by) => {
      const d = keyDate(key);
      d.setMonth(d.getMonth() + by);
      return isoDay(d).slice(0, 7);
    },
    // Day 0 of the next month is the last day of this one.
    slots: (key) => {
      const d = keyDate(key);
      const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      return Array.from({ length: days }, (_, i) => `${key}-${pad2(i + 1)}`);
    },
    slotLabel: (k) => `${Number(k.slice(8))}.`,
    slotTitle: dayLabel,
  },
  year: {
    label: 'Jahre',
    title: (key) => key,
    step: (key, by) => String(Number(key) + by),
    slots: (key) => Array.from({ length: 12 }, (_, i) => `${key}-${pad2(i + 1)}`),
    slotLabel: (k) => MONTHS[Number(k.slice(5, 7)) - 1],
    slotTitle: monthTitle,
  },
  all: {
    label: 'Gesamt',
    title: () => 'Seit dem ersten Anhören',
    // Every period at once, so there is no neighbouring one to step to - which
    // is also what hides the arrows.
    step: null,
    // From the first year something was played to the one running now.
    slots: (key, rows) => {
      if (!rows.length) return [];
      const from = Number(rows[0].key);
      const to = Math.max(from, new Date().getFullYear());
      return Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
    },
    slotLabel: (k) => k,
    slotTitle: (k) => k,
  },
};

const RANGE_ORDER = ['day', 'week', 'month', 'year', 'all'];

// Every slot the selected period consists of, carrying what the query found on
// it. The query only returns the slots something was played in, so without this
// two bars a month apart would stand side by side as if they were neighbours.
function series(range, key, rows) {
  const spec = RANGES[range];
  const found = new Map(rows.map((r) => [r.key, r]));
  return spec.slots(key, rows).map((slot) => {
    const row = found.get(slot) || { plays: 0, seconds: 0 };
    return {
      label: spec.slotLabel(slot),
      title: spec.slotTitle(slot),
      plays: row.plays,
      seconds: row.seconds,
    };
  });
}

// Past this many bars the columns get narrow (the 24 hours of a day, the 31
// days of a month) and the labels are allowed to wrap onto a second line
// instead of pushing the whole chart into a horizontal scroll.
const DENSE_FROM = 14;

// Bar heights are set through the CSSOM afterwards, because the CSP forbids inline styles.
// Both numbers stand at the bar: a value you only see on hover is a value you do not see.
function chart(rows) {
  if (!rows.some((r) => r.plays)) {
    return '<div class="empty small"><p>In diesem Zeitraum lief nichts.</p></div>';
  }
  const peak = Math.max(...rows.map((r) => r.seconds), 1);
  return `<div class="chart${rows.length >= DENSE_FROM ? ' dense' : ''}">${rows
    .map(
      (r) => `<div class="chart-col${r.plays ? '' : ' quiet'}" title="${esc(r.title)}: ${esc(fmt.durationLong(r.seconds))} · ${fmt.plural(r.plays, 'Wiedergabe', 'Wiedergaben')}">
          <div class="chart-track">
            <span class="chart-value num">${r.seconds ? esc(fmt.durationRack(r.seconds)) : ''}</span>
            <div class="chart-bar" data-bar="${Math.round((r.seconds / peak) * 100)}"></div>
          </div>
          <span class="chart-key">${esc(r.label)}</span>
          <span class="chart-plays num">${r.plays ? `${fmt.number(r.plays)}×` : ''}</span>
        </div>`
    )
    .join('')}</div>`;
}

// Ranked by time listened, not plays: two runs through a 20-minute suite outweigh five of a
// three-minute song. The play count stays on the row but neither orders nor draws the bar.
function topList(title, rows, href, subOf = null) {
  if (!rows.length) return '';
  const peak = Math.max(...rows.map((r) => r.seconds), 1);
  return `<section class="top-list">
      <div class="section-head"><h2>${esc(title)}</h2></div>
      ${rows
        .map(
          (r, i) => `<a class="top-row" href="${href(r)}" data-link>
            <span class="top-rank num">${i + 1}</span>
            <span class="top-art">${r.covers?.length ? coverMosaic(r.covers, r.title) : art(r.cover, r.title)}</span>
            <span class="top-text">
              <span class="top-title">${esc(r.title)}</span>
              <span class="top-sub">${esc(
                subOf ? subOf(r) : r.artist || fmt.plural(r.tracks || 0, 'Song', 'Songs')
              )}</span>
            </span>
            <span class="top-meter"><span class="chart-bar" data-bar="${Math.round((r.seconds / peak) * 100)}"></span></span>
            <span class="top-count num">${fmt.number(r.plays)}×</span>
            <span class="top-time num">${esc(fmt.durationRack(r.seconds))}</span>
          </a>`
        )
        .join('')}
    </section>`;
}

// `span` (of the split readout's ten columns) and `sub` are only used by the library
// readout, where two values need more room than a plain count.
const readoutCell = (label, value, opts = {}) =>
  `<div class="readout-cell${opts.accent ? ' accent' : ''}${opts.span ? ` span-${opts.span}` : ''}">
    <span class="rack-label">${esc(label)}</span>
    <span class="readout-value">${esc(value)}</span>
    ${opts.sub ? `<span class="readout-sub">${esc(opts.sub)}</span>` : ''}
  </div>`;

// Music first, then the spoken libraries in sidebar order, then films and series.
const KIND_LABELS = {
  music: 'Musik', podcast: 'Podcasts', book: 'Hörbücher', drama: 'Hörspiele', movie: 'Filme', show: 'Serien',
};
const KIND_ORDER = ['music', 'podcast', 'book', 'drama', 'movie', 'show'];

// Every kind gets a row, a silent one too: "Podcasts 0 Sek." says podcasts are counted at
// all. Shares are of the total, so the bars compare with each other.
function kindTable(kinds) {
  const total = kinds.total.seconds;
  const row = (key, label, value) => {
    const share = total ? Math.round((value.seconds / total) * 100) : 0;
    return `<div class="kind-row${value.seconds ? '' : ' quiet'}${key === 'total' ? ' total' : ''}">
        <span class="kind-name">${esc(label)}</span>
        <span class="top-meter">${
          key === 'total' ? '' : `<span class="chart-bar" data-bar="${share}"></span>`
        }</span>
        <span class="kind-share num">${key === 'total' ? '' : `${share} %`}</span>
        <span class="top-count num">${fmt.number(value.plays)}×</span>
        <span class="kind-time num">${esc(fmt.durationRack(value.seconds))}</span>
      </div>`;
  };

  return `<div class="panel">
      <h2>Spielzeit</h2>
      <p class="panel-hint">Was in diesem Zeitraum wirklich gelaufen ist, nach Bibliothek
        getrennt. Gesprochenes, Filme und Serien zählen genauso mit wie Musik.</p>
      <div class="kind-list">
        ${KIND_ORDER.map((k) => row(k, KIND_LABELS[k], kinds[k])).join('')}
        ${row('total', 'Gesamt', kinds.total)}
      </div>
    </div>`;
}

// One row per spoken library, not three readouts: they answer the same question in
// different words (Folgen, Teile), and three readouts would say it three times.
function spokenPanel(spoken) {
  const rows = [
    {
      label: 'Podcasts',
      href: '/podcasts',
      sub: [
        fmt.plural(spoken.podcasts.shows, 'Show', 'Shows'),
        fmt.plural(spoken.podcasts.episodes, 'Folge', 'Folgen'),
        `${fmt.number(spoken.podcasts.unplayed)} ungehört`,
      ],
      seconds: spoken.podcasts.duration,
    },
    {
      label: 'Hörbücher',
      href: '/audiobooks',
      sub: [
        fmt.plural(spoken.books.books, 'Buch', 'Bücher'),
        fmt.plural(spoken.books.authors, 'Autor', 'Autoren'),
        `${fmt.number(spoken.books.open)} offen`,
      ],
      seconds: spoken.books.duration,
    },
    {
      label: 'Hörspiele',
      href: '/audiodramas',
      sub: [
        fmt.plural(spoken.dramas.books, 'Hörspiel', 'Hörspiele'),
        fmt.plural(spoken.dramas.authors, 'Autor', 'Autoren'),
        `${fmt.number(spoken.dramas.open)} offen`,
      ],
      seconds: spoken.dramas.duration,
    },
  ];

  return `<div class="panel">
      <h2>Gesprochenes</h2>
      <div class="kind-list">
        ${rows
          .map(
            (r) => `<a class="kind-row wide" href="${r.href}" data-link>
              <span class="kind-text">
                <span class="kind-name">${esc(r.label)}</span>
                <span class="kind-sub">${esc(r.sub.join(' · '))}</span>
              </span>
              <span class="kind-time num">${esc(fmt.durationRack(r.seconds))}</span>
            </a>`
          )
          .join('')}
      </div>
    </div>`;
}

// Re-rendered in one piece on every selection change, so no part of it can be left
// showing the previous period's numbers.
function periodSection(listening) {
  const { range, key, first, current, totals } = listening.period;
  const spec = RANGES[range];

  const switcher = RANGE_ORDER.map(
    (r) =>
      `<button type="button" data-range="${r}"${r === range ? ' class="active"' : ''}>${RANGES[r].label}</button>`
  ).join('');

  // The arrows stop where the history does: at the period the first play falls
  // into, and at the one that is running now. Both ends come from the server as
  // a key of the same shape, so comparing the strings is the whole test.
  const arrow = (dir, label, iconName, off) =>
    `<button type="button" class="icon-btn" data-period="${spec.step(key, dir)}" aria-label="${label}"${
      off ? ' disabled' : ''
    }>${icon(iconName)}</button>`;

  const nav = `<div class="period-nav">
      ${spec.step ? arrow(-1, 'Früherer Zeitraum', 'chevron-left', !first || key <= first) : ''}
      <span class="period-title">${esc(spec.title(key))}</span>
      ${spec.step ? arrow(1, 'Späterer Zeitraum', 'chevron-right', key >= current) : ''}
    </div>`;

  return `<div class="panel">
      <div class="panel-head-row">
        <h2>Zeitraum</h2>
        <div class="seg-switch" role="group" aria-label="Zeitraum">${switcher}</div>
      </div>
      ${nav}
      <div class="readout">
        ${readoutCell('Spielzeit', fmt.durationRack(totals.seconds), { accent: true })}
        ${readoutCell('Wiedergaben', fmt.number(totals.plays))}
        ${readoutCell('Songs', fmt.number(totals.tracks))}
        ${readoutCell('Interpreten', fmt.number(totals.artists))}
        ${readoutCell('Alben', fmt.number(totals.albums))}
      </div>
      <div class="mt-lg">${chart(series(range, key, listening.chart))}</div>
    </div>

    ${kindTable(listening.period.kinds)}

    ${topList('Meistgehörte Songs', listening.top.tracks, (r) =>
      r.albumId ? `/albums/${r.albumId}` : `/artists/${r.artistId}`
    )}
    ${topList('Meistgehörte Interpreten', listening.top.artists, (r) => `/artists/${r.id}`)}
    ${topList('Meistgehörte Alben', listening.top.albums, (r) => `/albums/${r.id}`)}
    ${topList('Meistgehörtes Gesprochenes', listening.top.spoken, spokenHref, spokenSub)}
    ${topList(
      'Meistgesehene Videos',
      listening.top.videos || [],
      (r) => `/${r.kind === 'movie' ? 'movies' : 'shows'}/${r.id}`,
      (r) => (r.kind === 'movie' ? 'Film' : 'Serie')
    )}`;
}

// Where a row of the spoken top list leads. The three libraries have three
// different paths, and the row carries the kind precisely so this can be a
// lookup rather than a guess from the shape of the id.
const spokenHref = (r) =>
  r.kind === 'podcast'
    ? `/podcasts/${r.id}`
    : `/${r.kind === 'drama' ? 'audiodramas' : 'audiobooks'}/books/${r.id}`;

// One list holds three libraries, so every row says which one it is. The author
// follows where there is one - a show has none, and a fallback to the "n Songs"
// the music lists print would be nonsense on a podcast.
const SPOKEN_WORDS = { podcast: 'Podcast', book: 'Hörbuch', drama: 'Hörspiel' };
const spokenSub = (r) =>
  [SPOKEN_WORDS[r.kind] || 'Gesprochenes', r.artist].filter(Boolean).join(' · ');

export async function stats(params, ctx) {
  // The page opens on the width the account picked last - "Gesamt" stays
  // "Gesamt" until it is changed again. Only the width is kept, not which
  // period the arrows walked to: a saved day would be yesterday tomorrow.
  const saved = ctx.prefs.statsRange;
  const { library, spoken, listening } = await api.stats(saved ? { range: saved } : {});
  const t = listening.totals;
  // Which period is on screen. The arrows step from it, so it has to survive
  // between two renders of the block.
  let showing = listening.period;
  // The day the most was listened to sits in the library readout - the one
  // panel above the period that speaks for all of the history.
  const best = t.bestDay;

  return {
    title: 'Statistik',
    html: `${pageHead(
      'System',
      'Statistik',
      'Alles, was du gehört hast - über alle Geräte hinweg, gezählt für deinen Account.'
    )}

      <div class="panel">
        <h2>Bibliothek</h2>
        ${
          t.plays
            ? ''
            : '<p class="panel-hint">Sobald du etwas hörst, füllt sich diese Seite von selbst. Ein Song zählt, wenn er 30 Sekunden gelaufen ist.</p>'
        }
        <div class="readout split">
          ${readoutCell('Songs', fmt.number(library.tracks))}
          ${readoutCell('Interpreten', fmt.number(library.artists))}
          ${readoutCell('Alben', fmt.number(library.albums))}
          ${readoutCell('Singles', fmt.number(library.singles))}
          ${readoutCell('Genres', fmt.number(library.genres))}
          ${readoutCell('Spielzeit', fmt.durationRack(library.duration), {
            accent: true,
            span: best ? 5 : 10,
          })}
          ${
            best
              ? readoutCell('Bester Tag', fmt.durationRack(best.seconds), {
                  span: 5,
                  sub: RANGES.day.title(best.day),
                })
              : ''
          }
        </div>
      </div>

      ${spokenPanel(spoken)}

      ${
        t.plays
          ? `<div class="panel">
        <h2>Durchschnitt</h2>
        <p class="panel-hint">Alles gemessen, nichts hochgerechnet: Grundlage sind die
          ${fmt.plural(t.days, 'Tag', 'Tage')} seit dem ersten Anhören am ${esc(fmt.date(t.firstPlay))}.
          Ein Hörtag ist ein Tag, an dem wirklich etwas lief - Musik oder Gesprochenes
          (${fmt.plural(t.activeDays, 'Tag', 'Tage')}).</p>
        <div class="readout">
          ${readoutCell('Pro Tag', fmt.durationRack(listening.average.day))}
          ${readoutCell('Pro Hörtag', fmt.durationRack(listening.average.activeDay))}
          ${readoutCell('Pro Wiedergabe', `${fmt.duration(listening.average.play)} Min.`)}
          ${readoutCell('Wiedergaben pro Tag', fmt.number(Math.round(listening.average.playsPerDay * 10) / 10))}
        </div>
      </div>`
          : ''
      }

      <div id="period-view">${periodSection(listening)}</div>`,

    after(root, ctx2) {
      applyBars(root);
      const view = root.querySelector('#period-view');
      if (!view) return;

      // Either control refetches the whole block, so the top lists are never older than the
      // switch. A new width lands on the current period.
      let busy = false;
      view.addEventListener('click', async (e) => {
        const width = e.target.closest('[data-range]');
        const step = e.target.closest('[data-period]');
        if ((!width && !step) || busy) return;
        busy = true;
        view.classList.add('busy');
        try {
          const data = await api.stats(
            width ? { range: width.dataset.range } : { range: showing.range, period: step.dataset.period }
          );
          // Remembered only once the width really answered, so a failed
          // request cannot leave the page opening on something it never showed.
          if (width) ctx2.setPref('statsRange', width.dataset.range);
          showing = data.listening.period;
          view.innerHTML = periodSection(data.listening);
          applyBars(view);
        } catch (err) {
          toast(errorText(err), 'err');
        } finally {
          busy = false;
          view.classList.remove('busy');
        }
      });
    },
  };
}

// Bar sizes are data, not markup - same reason as the scan progress bar.
function applyBars(root) {
  root.querySelectorAll('[data-bar]').forEach((bar) => {
    const percent = `${bar.dataset.bar}%`;
    if (bar.closest('.top-meter')) bar.style.width = percent;
    else bar.style.height = percent;
  });
}

// --- Settings ---------------------------------------------------------------

// The layout sits next to the folder it describes, so finding the rule for music does not
// mean reading about podcasts. Music and video need two lines.
function dirRow(label, dir, layout) {
  return `<div class="setting-row">
        <div>
          <div class="setting-label">${label}</div>
          <div class="setting-sub num">${esc(dir || '')}</div>
          ${layout.map((line) => `<div class="setting-sub num setting-layout">${esc(line)}</div>`).join('')}
        </div>
      </div>`;
}

// The running scan reports its progress here, right under the button that
// started it - that is the whole feedback, there is no toast for it.
function scanBlock(scan, lastScan) {
  const running = scan.running;
  // While the folder is still being walked the file count is unknown, so there
  // is no honest percentage yet and the bar runs indeterminate.
  const measured = running && scan.total > 0;
  const percent = measured ? Math.round((scan.done / scan.total) * 100) : 0;
  const phases = {
    walking: 'Ordner wird gelesen',
    reading: 'Dateien werden ausgelesen',
    pruning: 'Aufräumen',
    // Usually by far the longest phase: the whole library is re-encoded once so no phone
    // ever waits for one.
    transcoding: 'Kleinere Qualität wird erzeugt',
    metadata: 'Film- und Seriendaten von TMDB',
  };
  const tmdbState = scan.tmdb
    ? scan.tmdbError
      ? `Fehler: ${scan.tmdbError}`
      : 'Verbunden. Beschreibungen, Besetzung und fehlende Bilder kommen beim Scan von TMDB.'
    : 'Kein TMDB_API_KEY gesetzt. Filme und Serien zeigen nur, was in den Ordnern liegt.';

  return `<div id="scan-block">
      ${dirRow('Musikordner', scan.musicDir, [
        'Interpret / Album / 01 - Titel.flac',
        'Various / Album / 01 - Interpret - Titel.flac',
      ])}
      ${dirRow('Podcast-Ordner', scan.podcastDir, ['Podcast / #001 Titel.mp3'])}
      ${dirRow('Hörbuch-Ordner', scan.audiobookDir, ['Autor / Buch / 01 - Teil.mp3'])}
      ${dirRow('Hörspiel-Ordner', scan.audiodramaDir, ['Autor / Hörspiel / 01 - Teil.mp3'])}
      ${dirRow('Film- und Serien-Ordner', scan.videoDir, [
        'movies / Titel (Jahr) / Titel (Jahr).mkv',
        'shows / Serie (Jahr) / Season 01 / 01 - Titel.mkv',
      ])}
      <div class="setting-row">
        <div>
          <div class="setting-label">Metadaten für Filme und Serien</div>
          <div class="setting-sub">${esc(tmdbState)}</div>
        </div>
      </div>
      <div class="setting-row">
        <div>
          <div class="setting-label">Letzter Scan</div>
          <div class="setting-sub">${lastScan ? esc(fmt.dateTime(lastScan.replace('T', ' ').slice(0, 19))) : 'Noch nie'}</div>
        </div>
        <button type="button" class="btn btn-ghost" data-scan ${running ? 'disabled' : ''}>
          ${icon('refresh', 16)} ${running ? 'Läuft …' : 'Bibliothek scannen'}
        </button>
      </div>
      ${
        running
          ? `<div class="scan-progress">
              <div class="scan-progress-head">
                <span class="setting-sub">${esc(phases[scan.phase] || 'Scan läuft')}${
                  measured ? ` · ${fmt.number(scan.done)} von ${fmt.number(scan.total)}` : ''
                }</span>
                ${measured ? `<span class="setting-sub num">${percent} %</span>` : ''}
              </div>
              <div class="progress${measured ? '' : ' indeterminate'}">
                <div class="progress-fill"${measured ? ` data-progress="${percent}"` : ''}></div>
              </div>
            </div>`
          : ''
      }
      ${
        !running && scan.phase === 'done' && scan.finishedAt
          ? `<div class="setting-sub mt-sm">
              ${fmt.number(scan.added)} neu · ${fmt.number(scan.updated)} aktualisiert · ${fmt.number(scan.removed)} entfernt${
                scan.kept ? ` · ${fmt.number(scan.kept)} fehlen, aber bewertet` : ''
              }${scan.failed ? ` · ${fmt.number(scan.failed)} nicht lesbar` : ''}
            </div>`
          : ''
      }
      ${scan.error ? `<div class="flash err mt-md">${esc(scan.error)}</div>` : ''}
      ${
        scan.problems && scan.problems.length
          ? `<div class="flash err mt-md">Nicht gelesen:<ul class="scan-problems">${scan.problems
              .map((p) => `<li>${esc(p)}</li>`)
              .join('')}</ul></div>`
          : ''
      }
    </div>`;
}

function issueRows(issues) {
  if (!issues.length) {
    return `<div class="empty small"><p>Alles gefunden. Hier landen Songs aus einem CSV-Import, die es in deiner Bibliothek nicht gibt.</p></div>`;
  }
  return `<div class="issue-list">${issues
    .map(
      (i) => `<div class="issue" data-issue="${i.id}">
        <div class="issue-text">
          <div class="issue-playlist">${esc(i.currentPlaylistName || i.playlistName || 'Ohne Playlist')}</div>
          <div class="issue-title">${esc(i.title)}</div>
          <div class="issue-sub">${esc([i.artists, i.album].filter(Boolean).join(' · '))}</div>
        </div>
        <button type="button" class="icon-btn icon-btn-sm" data-dismiss-issue="${i.id}"
          aria-label="Meldung verwerfen" title="Meldung verwerfen">${icon('x', 15)}</button>
      </div>`
    )
    .join('')}</div>`;
}

// What still holds the song (rating, playlists) leads, as it is what the button lets go of.
// The album opens in a new tab: this page is worked through, and losing the place in it
// after every third entry would be the annoyance all over again.
function missingRows(list) {
  if (!list.length) {
    return `<div class="empty small"><p>Nichts vermisst. Hier landen Songs, deren Datei weg ist und die du bewertet oder in eine Playlist gelegt hast.</p></div>`;
  }
  return `<div class="issue-list">${list
    .map((m) => {
      // Since when, and what it is still hanging in. The stars are not repeated
      // here - they are drawn as stars, on the right.
      const why = [
        fmt.date(m.missingAt) ? `Fehlt seit ${fmt.date(m.missingAt)}` : 'Fehlt',
        ...m.playlists.map((n) => esc(n)),
      ].join(' <span class="dot">·</span> ');
      const album = m.album
        ? m.albumId
          ? `<a href="/albums/${m.albumId}" target="_blank" rel="noopener">${esc(m.album)}</a>`
          : esc(m.album)
        : '';
      return `<div class="issue missing" data-missing="${m.id}">
        <div class="issue-text">
          <div class="issue-playlist">${why}</div>
          <div class="issue-title">${esc(m.title)}</div>
          <div class="issue-sub">${[esc(m.artist), album].filter(Boolean).join(' · ')}</div>
          <div class="issue-path" title="${esc(m.path)}">${esc(m.path)}</div>
        </div>
        ${stars(m.stars, m.id, true)}
        <button type="button" class="btn btn-ghost btn-sm" data-drop-missing="${m.id}"
          data-title="${esc(m.title)}">Entfernen</button>
      </div>`;
    })
    .join('')}</div>`;
}

export async function settings(_params, ctx) {
  const [status, issueData, missingData, quality] = await Promise.all([
    api.scanStatus(),
    api.issues(),
    api.missing(),
    // An instance without ffmpeg can only serve the original, and the picker has
    // to say so rather than offer a choice that quietly does nothing.
    api.quality().catch(() => null),
  ]);

  // Both kinds in one number, and the span is always there even at zero: it is
  // counted down again from the page as entries go, and a span that was never
  // rendered cannot be written to.
  const openNotices = issueData.issues.length + missingData.missing.length;

  return {
    title: 'Einstellungen',
    html: `${pageHead('Konto & Bibliothek', 'Einstellungen', '')}

      <div class="panel">
        <h2>Bibliothek</h2>
        <p class="panel-hint">Sonorus liest die eingehängten Ordner nur - deine Dateien werden nie verändert.</p>
        ${scanBlock(status.scan, status.lastScan)}
      </div>

      <div class="panel">
        <h2>Playlist aus CSV importieren</h2>
        <p class="panel-hint">Erwartet eine Kopfzeile mit den Spalten <strong>playlist</strong>, <strong>title</strong>, <strong>artists</strong> und <strong>album</strong>.</p>
        <div class="drop-zone" id="csv-drop" tabindex="0" role="button">
          ${icon('upload', 22)}
          <div class="mt-sm">CSV-Datei hierher ziehen oder klicken zum Auswählen</div>
        </div>
        <input type="file" id="csv-input" accept=".csv,text/csv" hidden />
      </div>

      <div class="panel">
        <h2>Mitteilungen
          <span class="issue-count" id="notice-count"${openNotices ? '' : ' hidden'}>${
            openNotices ? fmt.number(openNotices) : ''
          }</span>
        </h2>

        <div class="rack-label mt-sm">Datei weg, Bewertung geblieben</div>
        <p class="panel-hint">Songs mit Bewertung oder Playlist-Eintrag, deren Datei der letzte Scan nicht gefunden hat.</p>
        <div id="missing-block">${missingRows(missingData.missing)}</div>

        <div class="rack-label mt-lg">Aus einem CSV-Import</div>
        <p class="panel-hint">Songs aus einem CSV-Import, zu denen keine Datei in der Bibliothek passt.</p>
        <div id="issues-block">${issueRows(issueData.issues)}</div>
        ${
          issueData.issues.length
            ? `<div class="form-actions">
                <button type="button" class="btn btn-ghost" data-recheck-issues>${icon('refresh', 15)} Erneut prüfen</button>
                <button type="button" class="btn btn-danger" data-clear-issues>Alle verwerfen</button>
              </div>`
            : ''
        }
      </div>

      <div class="panel">
        <h2>Qualität</h2>
        <p class="panel-hint">Gilt nur für <strong>dieses Gerät</strong> und nur fürs Streamen -
          die Einstellung liegt im Browser, nicht im Konto.</p>
        ${qualityBlock(quality)}
      </div>

      <div class="panel">
        <h2>Darstellung</h2>
        <div class="setting-row">
          <div class="setting-label">Erscheinungsbild</div>
          ${themeSwitch()}
        </div>
      </div>`,

    // The return value is the router's cleanup hook - without passing it on,
    // the wiring would never be torn down.
    after(root, ctx2) {
      return wireSettings(root, ctx2);
    },
  };
}

// Only a picker and a readout: the choice is the feature, and the size answers "warum ist
// die Platte voll" on the page rather than in a shell.
function qualityBlock(quality) {
  if (!quality || !quality.ready) {
    return `<div class="setting-row">
        <div>
          <div class="setting-label">Nur Original</div>
          <div class="setting-sub">Auf diesem Server ist kein ffmpeg installiert, also gibt es
            nichts umzurechnen.</div>
        </div>
      </div>`;
  }

  const chosen = qualityPref.current();
  const buttons = qualityPref.QUALITIES.map(
    (q) =>
      `<button type="button" data-quality-choice="${q.value}"${
        chosen === q.value ? ' class="active"' : ''
      }>${esc(q.label)}</button>`
  ).join('');
  const hint = qualityPref.QUALITIES.find((q) => q.value === chosen)?.hint || '';
  const cache = quality.cache || {};
  const batch = quality.batch || {};

  return `<div class="setting-row">
      <div>
        <div class="setting-label">Streaming-Qualität</div>
        <div class="setting-sub" data-quality-hint>${esc(hint)}</div>
      </div>
      <div class="seg-switch" role="group" aria-label="Streaming-Qualität">${buttons}</div>
    </div>
    <div class="setting-row">
      <div>
        <div class="setting-label">Zwischenspeicher</div>
        <div class="setting-sub">${fmt.number(cache.files || 0)} Dateien · ${fmt.bytes(cache.bytes || 0)} · ${
          // Whether anything is ever thrown away is the one thing this row could
          // not say, and it is the thing worth knowing: past the limit the least
          // recently used copies are deleted, and without one nothing ever is.
          cache.maxBytes ? `Limit ${fmt.bytes(cache.maxBytes)}` : 'kein Limit'
        }${
          batch.running ? ` · wird gerade erzeugt (${fmt.number(batch.done)} von ${fmt.number(batch.total)})` : ''
        }</div>
      </div>
    </div>`;
}

// For screens where the topbar drops its theme buttons: `.theme-switch` is hidden below
// 760 px, hence `.seg-switch`. app.js's delegated listener handles the click; the storage
// key is the one theme-init.js reads before the first paint.
function themeSwitch() {
  let choice = 'dark';
  try {
    const saved = localStorage.getItem('sonorus-theme');
    if (['light', 'dark', 'system'].includes(saved)) choice = saved;
  } catch {
    // storage disabled - dark is the default anyway
  }
  const button = (value, label) =>
    `<button type="button" data-theme-choice="${value}"${choice === value ? ' class="active"' : ''}>${label}</button>`;
  return `<div class="seg-switch" role="group" aria-label="Erscheinungsbild">
      ${button('system', 'Auto')}${button('light', 'Hell')}${button('dark', 'Dunkel')}
    </div>`;
}

// Account management, reached from the account menu and nowhere else. Admin
// only, front and back: a normal user is not shown who else has an account, and
// `GET /api/users` says no to them as well.
export async function accounts(_params, ctx) {
  if (!ctx.user.isAdmin) {
    return {
      title: 'Konten',
      html: `${pageHead('Konto', 'Konten', '')}
        <div class="empty"><h3>Nur für Administratoren</h3>
        <p>Konten werden von einem Administrator angelegt und gelöscht.</p></div>`,
    };
  }

  const userData = await api.users();
  return {
    title: 'Konten',
    html: `${pageHead('Konto', 'Konten', 'Alle Konten teilen sich die Bibliothek. Playlists, Bewertungen und Verlauf gehören jeweils einem Konto.')}
      <div class="panel">
        <h2>Konten</h2>
        <div id="users-block">${userRows(userData.users, ctx.user, true)}</div>
        <form id="user-form" class="mt-lg">
          <div class="field-row">
            <div class="field">
              <label for="nu-user">Benutzername</label>
              <input type="text" id="nu-user" required />
            </div>
            <div class="field">
              <label for="nu-name">Anzeigename</label>
              <input type="text" id="nu-name" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="nu-pass">Passwort</label>
              <input type="password" id="nu-pass" autocomplete="new-password" required />
            </div>
            <div class="field field-bottom">
              <label class="checkbox"><input type="checkbox" id="nu-admin" /> Administrator</label>
            </div>
          </div>
          <div class="form-actions"><button type="submit" class="btn btn-primary">Konto anlegen</button></div>
        </form>
      </div>`,
    after(root, ctx2) {
      return wireAccounts(root, ctx2);
    },
  };
}

// The two actions of the accounts page. Its own wiring, like the settings page:
// the listener sits on #content, which outlives the view, so it has to be able
// to go away again.
function wireAccounts(root, ctx) {
  const wiring = new AbortController();

  root.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-delete-user]');
    if (!del) return;
    const ok = await confirmDialog({
      title: 'Konto löschen',
      message: `Das Konto "${del.dataset.userName}" wird gelöscht, zusammen mit seinen Playlists, Bewertungen und seinem Verlauf. Die Musikdateien bleiben unberührt. Das lässt sich nicht rückgängig machen.`,
      confirmLabel: 'Konto löschen',
    });
    if (!ok) return;
    try {
      const res = await api.deleteUser(del.dataset.deleteUser);
      if (res.self) return window.location.reload();
      root.querySelector('#users-block').innerHTML = userRows(res.users, ctx.user, true);
      toast('Konto gelöscht.');
    } catch (err) {
      toast(errorText(err), 'err');
    }
  }, { signal: wiring.signal });

  const userForm = root.querySelector('#user-form');
  if (userForm) {
    userForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api.createUser({
          username: root.querySelector('#nu-user').value,
          displayName: root.querySelector('#nu-name').value,
          password: root.querySelector('#nu-pass').value,
          isAdmin: root.querySelector('#nu-admin').checked,
        });
        userForm.reset();
        root.querySelector('#users-block').innerHTML = userRows(res.users, ctx.user, true);
        toast('Konto angelegt.');
      } catch (err) {
        toast(errorText(err), 'err');
      }
    });
  }

  return () => wiring.abort();
}

function userRows(users, me, isAdmin) {
  return users
    .map(
      (u) => `<div class="user-row">
        <span class="avatar avatar-md">${
          u.avatar ? `<img src="${esc(u.avatar)}" alt="" />` : esc((u.display_name || u.username).charAt(0).toUpperCase())
        }</span>
        <div class="user-row-text">
          <div class="user-row-name">${esc(u.display_name || u.username)}
            ${u.is_admin ? '<span class="badge admin">Admin</span>' : ''}
            ${u.id === me.id ? '<span class="badge you">Du</span>' : ''}
          </div>
          <div class="user-row-sub">@${esc(u.username)}</div>
        </div>
        ${
          isAdmin
            ? `<button type="button" class="icon-btn danger" data-delete-user="${u.id}"
                 data-user-name="${esc(u.display_name || u.username)}"
                 aria-label="Konto löschen">${icon('trash', 16)}</button>`
            : ''
        }
      </div>`
    )
    .join('');
}

// Settings has enough interaction to warrant its own wiring, like the accounts page.
function wireSettings(root, ctx) {
  let scanTimer = null;
  // The number beside the heading is written at render time, so it has to be
  // counted down again here - otherwise clearing the last notice leaves a page
  // that still says there are two, until it is reloaded.
  const drawNoticeCount = () => {
    const badge = root.querySelector('#notice-count');
    if (!badge) return;
    const open = root.querySelectorAll('#missing-block .issue, #issues-block .issue').length;
    badge.textContent = open ? fmt.number(open) : '';
    badge.hidden = !open;
  };
  // root is #content and outlives the view, so the delegated listener below has
  // to go when the view does - otherwise a second visit to the settings page
  // leaves two handlers behind and every click fires twice.
  const wiring = new AbortController();
  paintProgress(root);

  const stopPolling = () => {
    clearInterval(scanTimer);
    scanTimer = null;
  };

  const drawScan = (scan, lastScan) => {
    const block = root.querySelector('#scan-block');
    if (!block) return false;
    block.outerHTML = scanBlock(scan, lastScan);
    paintProgress(root);
    return true;
  };

  const refreshScan = async () => {
    const status = await api.scanStatus();
    if (!drawScan(status.scan, status.lastScan)) return stopPolling();
    if (!status.scan.running) {
      stopPolling();
      ctx.refreshShell();
    }
  };

  root.addEventListener('click', async (e) => {
    const scanBtn = e.target.closest('[data-scan]');
    if (scanBtn) {
      scanBtn.disabled = true;
      try {
        // The POST already answers with the started scan, so the progress bar
        // is on screen before the first poll comes back.
        const res = await api.startScan();
        drawScan(res.scan, res.lastScan);
        if (!scanTimer) scanTimer = setInterval(refreshScan, 600);
      } catch (err) {
        scanBtn.disabled = false;
        toast(errorText(err), 'err');
      }
      return;
    }

    const drop = e.target.closest('[data-drop-missing]');
    if (drop) {
      // The dialog has to say which of the two it is, because only one of them
      // is free: a song that was never played leaves nothing behind, one that
      // was keeps its row so that the minutes stay in the statistics.
      const ok = await confirmDialog({
        title: 'Eintrag entfernen',
        message: `Die Bewertung von "${drop.dataset.title}" und seine Plätze in deinen Playlists werden gelöscht. Damit verschwindet der Song überall aus Sonorus. Was du von ihm gehört hast, bleibt in der Statistik. Rückgängig machen lässt sich das nicht.`,
        confirmLabel: 'Entfernen',
      });
      if (!ok) return;
      try {
        const res = await api.dropMissing(drop.dataset.dropMissing);
        const block = root.querySelector('#missing-block');
        if (block) block.innerHTML = missingRows(res.missing);
        drawNoticeCount();
        ctx.refreshShell();
      } catch (err) {
        toast(errorText(err), 'err');
      }
      return;
    }

    const dismiss = e.target.closest('[data-dismiss-issue]');
    if (dismiss) {
      try {
        await api.dismissIssue(dismiss.dataset.dismissIssue);
        dismiss.closest('.issue').remove();
        drawNoticeCount();
        ctx.refreshShell();
      } catch (err) {
        toast(errorText(err), 'err');
      }
      return;
    }

    if (e.target.closest('[data-recheck-issues]')) {
      try {
        const res = await api.recheckIssues();
        toast(
          res.resolved
            ? `${res.resolved} ${res.resolved === 1 ? 'Song' : 'Songs'} gefunden und einsortiert.`
            : 'Keine der fehlenden Songs ist inzwischen in der Bibliothek.'
        );
        ctx.navigate('/settings', { replace: true });
      } catch (err) {
        toast(errorText(err), 'err');
      }
      return;
    }

    if (e.target.closest('[data-clear-issues]')) {
      const ok = await confirmDialog({
        title: 'Alle Mitteilungen verwerfen',
        message:
          'Alle Einträge über fehlende Songs werden gelöscht. Die Information, welche Songs deiner Bibliothek fehlen, ist danach weg. Das lässt sich nicht rückgängig machen.',
        confirmLabel: 'Alle verwerfen',
      });
      if (!ok) return;
      await api.clearIssues();
      ctx.navigate('/settings', { replace: true });
      return;
    }

  }, { signal: wiring.signal });

  // CSV import: read the file in the browser and post its text.
  const drop = root.querySelector('#csv-drop');
  const input = root.querySelector('#csv-input');

  const handleFile = async (file) => {
    if (!file) return;
    const text = await file.text();
    openImportDialog(text, file.name, ctx);
  };

  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => handleFile(input.files[0]));
  ['dragenter', 'dragover'].forEach((type) =>
    drop.addEventListener(type, (e) => {
      e.preventDefault();
      drop.classList.add('over');
    })
  );
  ['dragleave', 'drop'].forEach((type) =>
    drop.addEventListener(type, (e) => {
      e.preventDefault();
      drop.classList.remove('over');
    })
  );
  drop.addEventListener('drop', (e) => handleFile(e.dataTransfer.files[0]));

  // A scan started elsewhere (or on server start) should show its progress here
  // too. The interval belongs to this view; leaving the page must stop it.
  api.scanStatus().then(({ scan, lastScan }) => {
    if (!scan.running || scanTimer) return;
    drawScan(scan, lastScan);
    scanTimer = setInterval(refreshScan, 600);
  });

  return () => {
    stopPolling();
    wiring.abort();
  };
}

// The import dialog: confirm the target, then show what matched and what did
// not. The missing songs are never dropped silently.
function openImportDialog(text, fileName, ctx) {
  const suggested = fileName.replace(/\.csv$/i, '');
  modal({
    title: 'CSV importieren',
    body: `<p class="panel-hint">Aus <strong>${esc(fileName)}</strong>. Enthält die Datei eine Spalte <code>playlist</code>, wird pro Name eine eigene Playlist angelegt.</p>
      <div class="field">
        <label for="imp-name">Playlist-Name (falls die Datei keine Spalte dafür hat)</label>
        <input type="text" id="imp-name" value="${esc(suggested)}" />
      </div>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="button" class="btn btn-primary" data-run>Importieren</button>`,
    onOpen(root) {
      root.querySelector('[data-run]').addEventListener('click', async (e) => {
        const button = e.currentTarget;
        button.disabled = true;
        button.textContent = 'Wird importiert …';
        try {
          const result = await api.importCsv({
            text,
            name: root.querySelector('#imp-name').value || suggested,
          });
          closeModal();
          showImportResult(result, ctx);
          ctx.refreshShell();
        } catch (err) {
          toast(errorText(err), 'err');
          button.disabled = false;
          button.textContent = 'Importieren';
        }
      });
    },
  });
}

function showImportResult(result, ctx) {
  const lists = result.playlists
    .map(
      (p) =>
        `<div class="setting-row">
          <div>
            <div class="setting-label">${esc(p.name)}</div>
            <div class="setting-sub">${fmt.number(p.matched)} übernommen${p.missing ? ` · ${fmt.number(p.missing)} fehlen` : ''}</div>
          </div>
          <a class="btn btn-ghost btn-sm" href="/playlists/${p.id}" data-link data-close>Öffnen</a>
        </div>`
    )
    .join('');

  modal({
    title: 'Import abgeschlossen',
    wide: true,
    body: `<div class="import-summary">
        <div class="import-stat"><span class="rack-label">Zeilen</span><span class="value num">${fmt.number(result.total)}</span></div>
        <div class="import-stat matched"><span class="rack-label">Übernommen</span><span class="value num">${fmt.number(result.matched)}</span></div>
        <div class="import-stat missing"><span class="rack-label">Nicht gefunden</span><span class="value num">${fmt.number(result.missing)}</span></div>
      </div>
      ${lists}
      ${
        result.missing
          ? `<p class="panel-hint mt-lg">Die ${fmt.number(result.missing)} fehlenden Songs stehen ab jetzt unter <strong>Einstellungen → Mitteilungen</strong>, mit Titel, Interpret und Album. Sobald du die Dateien ergänzt und neu scannst, wandern sie automatisch in die Playlist.</p>`
          : ''
      }`,
    footer: `<button type="button" class="btn btn-primary" data-close>Fertig</button>`,
    onOpen(root) {
      root.querySelectorAll('a[data-link]').forEach((a) =>
        a.addEventListener('click', (e) => {
          e.preventDefault();
          closeModal();
          ctx.navigate(a.getAttribute('href'));
        })
      );
    },
  });
}
