// Boot, routing, sidebar, and the wiring between the DOM and the player.
// One page on purpose: the router swaps <main> and leaves the <audio> element
// alone, so navigating never interrupts playback.

import { api, errorText, ApiError } from './api.js';
import { icon, paintIcons } from './icons.js';
import * as fmt from './format.js';
import {
  esc, art, stars, toast, modal, closeModal, confirmDialog,
  contextMenu, closeContextMenu, lightbox, setOverlayHooks,
} from './ui.js';
import * as views from './views.js';
import * as videoViews from './video-views.js';
import * as statsView from './stats.js';
import * as player from './player.js';
import * as qualityPref from './quality.js';
import * as loudnessPref from './loudness.js';
import * as pendingRatings from './pending.js';
import * as find from './find.js';
import * as vlist from './vlist.js';

const content = document.getElementById('content');
const sidebarNav = document.getElementById('sidebar-nav');
const sidebar = document.getElementById('sidebar');

// Shell state: everything the sidebar and the account menu draw from.
const shell = {
  user: null,
  siteName: 'Sonorus',
  playlists: { folders: [], loose: [] },
  starCounts: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  issues: 0,
  // Everything the account remembers between visits: the player settings and
  // the sort order of the album grid and the song table.
  prefs: {},
};

// What the current view is showing, so the transport buttons know what to play.
let view = { tracks: [], playlistId: null, favorites: null, cleanup: null };

// The page's own name: everything before the last " · ", because a dynamic
// playlist writes " · " into its name as well.
function pageName() {
  const at = document.title.lastIndexOf(' · ');
  return at < 0 ? document.title : document.title.slice(0, at);
}

const collapsedFolders = new Set(
  JSON.parse(localStorage.getItem('sonorus-folders-collapsed') || '[]')
);

// `compact` is the phone-shaped layout, `touch` is a finger driving it (no hover,
// no keyboard to open unasked). A small desktop window is compact but not touch.
const compact = window.matchMedia('(max-width: 900px)');
const touch = window.matchMedia('(hover: none)');

// ============================================================================
// Routing
// ============================================================================

// A star route can name several ratings at once ("/stars/4,5"), which is one
// combined list - see views.starred.
const ROUTES = [
  [/^\/$/, views.home],
  [/^\/tracks$/, views.tracks],
  [/^\/artists$/, views.artists],
  [/^\/artists\/(\d+)$/, views.artist, ['id']],
  [/^\/artists\/(\d+)\/singles$/, views.artistSingles, ['id']],
  // The star playlists narrowed to one artist, combinable the same way.
  [/^\/artists\/(\d+)\/stars\/([0-5](?:,[0-5])*)$/, views.artistStarred, ['id', 'stars']],
  [/^\/albums$/, views.albums],
  [/^\/albums\/(\d+)$/, views.album, ['id']],
  [/^\/genres$/, views.genres],
  // Like the star playlists, several genres are one combined list.
  [/^\/genres\/(\d+(?:,\d+)*)$/, views.genre, ['ids']],
  [/^\/podcasts$/, views.podcasts],
  [/^\/podcasts\/(\d+)$/, views.podcast, ['id']],
  [/^\/audiobooks$/, views.audiobooks],
  [/^\/audiobooks\/authors\/(\d+)$/, views.bookAuthor, ['id']],
  [/^\/audiobooks\/books\/(\d+)$/, views.audiobook, ['id']],
  [/^\/audiodramas$/, views.audiodramas],
  [/^\/audiodramas\/authors\/(\d+)$/, views.dramaAuthor, ['id']],
  [/^\/audiodramas\/books\/(\d+)$/, views.audiodrama, ['id']],
  [/^\/ebooks$/, views.ebooks],
  [/^\/ebooks\/authors\/(\d+)$/, views.ebookAuthor, ['id']],
  [/^\/ebooks\/books\/(\d+)$/, views.ebook, ['id']],
  [/^\/ebooks\/books\/(\d+)\/read$/, views.reader, ['id']],
  [/^\/videos$/, videoViews.videos],
  [/^\/movies$/, videoViews.movies],
  [/^\/movies\/(\d+)$/, videoViews.movie, ['id']],
  [/^\/shows$/, videoViews.shows],
  [/^\/shows\/(\d+)$/, videoViews.show, ['id']],
  [/^\/collections$/, videoViews.collections],
  [/^\/collections\/(\d+)$/, videoViews.collection, ['id']],
  [/^\/people\/(\d+)$/, videoViews.person, ['id']],
  [/^\/watch\/(\d+)$/, videoViews.watch, ['id']],
  [/^\/playlists\/(\d+)$/, views.playlist, ['id']],
  [/^\/stars\/([0-5](?:,[0-5])*)$/, views.starred, ['stars']],
  [/^\/search$/, views.search],
  [/^\/settings$/, views.settings],
  [/^\/stats(?:\/(tracks|artists|albums|genres|podcasts|books|dramas|movies|shows|decades|habits|library))?$/, statsView.stats, ['section']],
  [/^\/profile$/, views.profile],
  [/^\/accounts$/, views.accounts],
];

// Preferences are stored on the account, so a sort picked once follows the user
// to another device. Written through here so the shell's copy stays current
// without another round trip.
function setPref(key, value) {
  shell.prefs[key] = value;
  api.savePref(key, value).catch(() => {});
}

const ctx = {
  get user() {
    return shell.user;
  },
  setUser(user) {
    shell.user = user;
    renderAccount();
  },
  get prefs() {
    return shell.prefs;
  },
  setPref,
  navigate,
  refreshShell,
  // Draws the page again from fresh data without leaving the scroll position.
  refresh: () => render({ keep: true }),
  // A view that swaps its own list (a dynamic playlist after a filter change)
  // hands the new songs over, so the play buttons mean what is on screen.
  setTracks(tracks) {
    find.reset();
    view.tracks = tracks;
    paintIcons(content);
    vlist.mount(content);
    markPlayingRow();
  },
  setPlaylists(tree) {
    shell.playlists = tree;
    renderSidebar();
  },
};

// The browser never says whether back or forward leads anywhere, so the app
// counts its own position in the history stack to grey out the topbar arrows.
let historyIndex = 0;
let historyDepth = 0;
// Every entry the app writes carries a serial as well. It is the only way to
// tell a back press from a forward one in `popstate`, which the overlays below
// depend on.
let entrySeq = 0;

function initHistory() {
  const saved = window.history.state;
  historyIndex = saved && Number.isInteger(saved.idx) ? saved.idx : 0;
  // A reload lands in the middle of the stack with no way to learn what is
  // still ahead, so forward starts out greyed until something is pushed.
  historyDepth = historyIndex;
  entrySeq = saved && Number.isInteger(saved.seq) ? saved.seq : 0;
  window.history.replaceState({ idx: historyIndex, seq: entrySeq, ov: 0 }, '');
}

function renderNavArrows() {
  document.getElementById('nav-back').disabled = historyIndex <= 0;
  document.getElementById('nav-forward').disabled = historyIndex >= historyDepth;
}

function navigate(url, { replace = false } = {}) {
  // A link inside an overlay leads to a page, so the overlay goes with it - and
  // its history entry must not stay standing between the new page and the one
  // before it. The page takes the entry's place instead of stacking on top.
  const overlaid = overlays.length > 0;
  closeOverlays();
  // Following a link is asking for the library, and the library is what the big
  // view is standing in front of.
  closeBigView();

  if (replace) {
    window.history.replaceState({ idx: historyIndex, seq: entrySeq, ov: 0 }, '', url);
  } else {
    historyIndex += 1;
    historyDepth = historyIndex;
    entrySeq += 1;
    const state = { idx: historyIndex, seq: entrySeq, ov: 0 };
    if (overlaid) window.history.replaceState(state, '', url);
    else window.history.pushState(state, '', url);
  }
  render();
}

// --- Overlays and the phone's back button -----------------------------------
// On a phone "zurück" closes what lies over the page before it leaves the app,
// so every overlay pushes a history entry. It carries the page's `idx`, so the
// topbar arrows (which count pages) never notice it.
const overlays = [];

// `onDesktop` is for the big view: a mouse back button closes it too. Elsewhere a
// desktop closes overlays with Escape or a click, and its history stays pages.
function pushOverlay(name, close, { onDesktop = false } = {}) {
  if (!compact.matches && !onDesktop) return;
  overlays.push({ name, close });
  entrySeq += 1;
  window.history.pushState({ idx: historyIndex, seq: entrySeq, ov: overlays.length }, '');
}

// The history entry stays: history.go() is async and would race a navigation in
// the same click (the track menu closes, then navigates). `popstate` skips it.
function forgetOverlay(name) {
  const at = overlays.map((o) => o.name).lastIndexOf(name);
  if (at >= 0) overlays.splice(at, 1);
}

// Closes everything above `depth`, newest first. Every close function shrugs it
// off when its overlay is already gone, which is what makes this idempotent.
function closeOverlays(depth = 0) {
  while (overlays.length > depth) overlays.pop().close();
}

// The dialogs, menus and the lightbox live in ui.js and have no idea about the
// history - this is where they are hung into it.
setOverlayHooks({ push: pushOverlay, drop: forgetOverlay });

// Counts the renders so a slow answer cannot overwrite a newer list: two quick
// navigations overlap, and so do two ratings during a `keep` render.
let renderSeq = 0;

// `keep` re-renders a list that changed under the user (a rating moved a track
// out of it), so the scroll position survives. It skips the loading placeholder,
// which would collapse the content and lose the position.
async function render({ keep = false } = {}) {
  if (view.cleanup) {
    view.cleanup();
    view.cleanup = null;
  }
  closeContextMenu();
  // The rows the field was narrowing are about to be thrown away with the page.
  find.reset();
  renderNavArrows();

  const path = window.location.pathname;
  const search = new URLSearchParams(window.location.search);

  const match = ROUTES.map(([pattern, handler, names]) => {
    const m = path.match(pattern);
    return m ? { handler, names, m } : null;
  }).find(Boolean);

  if (!match) {
    content.innerHTML = `<div class="empty"><h3>Seite nicht gefunden</h3><p>Diese Adresse gehört zu keiner Ansicht.</p><a class="btn btn-primary" href="/" data-link>Zur Startseite</a></div>`;
    return;
  }

  const params = { get: (k) => search.get(k) };
  (match.names || []).forEach((name, i) => {
    params[name] = match.m[i + 1];
  });

  const scroll = keep ? content.scrollTop : 0;
  if (!keep) content.innerHTML = '<div class="loading">Wird geladen …</div>';
  const seq = (renderSeq += 1);
  try {
    const result = await match.handler(params, ctx);
    if (seq !== renderSeq) return; // a newer render is already on screen
    view.tracks = result.tracks || [];
    view.playlistId = result.playlistId || null;
    view.favorites = result.favorites || null;
    // The reading view is the one page that wants the window rather than the
    // column everything else is read in.
    content.classList.toggle('is-full', !!result.full);
    content.innerHTML = `<div class="content-inner">${result.html}</div>`;
    document.title = result.title ? `${result.title} · ${shell.siteName}` : shell.siteName;
    paintIcons(content);
    // The lists size their spacers first, so the old position exists again
    // before it is restored, and then draw the rows that are there.
    vlist.mount(content);
    content.scrollTop = scroll;
    vlist.update();
    if (result.after) view.cleanup = result.after(content, ctx) || null;
    markPlayingRow();
  } catch (err) {
    if (seq !== renderSeq) return;
    content.innerHTML = `<div class="empty"><h3>Konnte nicht geladen werden</h3><p>${esc(errorText(err))}</p></div>`;
  }
  renderSidebar();
}

window.addEventListener('popstate', (e) => {
  const state = e.state || {};
  const seq = Number.isInteger(state.seq) ? state.seq : 0;
  const backwards = seq < entrySeq;
  entrySeq = seq;

  const depth = state.ov || 0;
  const closed = overlays.length > depth;
  closeOverlays(depth);

  const idx = Number.isInteger(state.idx) ? state.idx : 0;
  if (idx !== historyIndex) {
    historyIndex = idx;
    render();
    return;
  }
  // The page did not change and nothing closed: this entry belonged to an
  // overlay that was closed by hand, so the press did nothing anybody can see.
  // Take it as the press it was meant to be and go back for real.
  if (backwards && !closed) window.history.back();
});

// Any anchor marked data-link navigates without a page load.
document.addEventListener('click', (e) => {
  // The play button on a film poster sits inside the poster's link.
  const watch = e.target.closest('[data-watch]');
  if (watch) {
    e.preventDefault();
    navigate(`/watch/${watch.dataset.watch}`);
    return;
  }
  const link = e.target.closest('a[data-link]');
  if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(link.getAttribute('href'));
  closeSidebar();
});

// ============================================================================
// Sidebar
// ============================================================================

function navItem({ href, label, iconName, count, active, extra = '' }) {
  return `<a class="nav-item${active ? ' active' : ''}" href="${href}" data-link>
      ${iconName ? icon(iconName, 17) : ''}
      <span class="nav-label">${esc(label)}</span>
      ${count !== undefined ? `<span class="nav-count">${fmt.number(count)}</span>` : ''}
      ${extra}
    </a>`;
}

function starRow(n) {
  const filled = Array.from({ length: 5 }, (_, i) =>
    i < n ? icon('star', 12) : `<span class="off">${icon('star-outline', 12)}</span>`
  ).join('');
  return `<span class="nav-stars" aria-hidden="true">${filled}</span>`;
}

// The ratings the current page is showing, so every one of them lights up in
// the sidebar - a combined list belongs to several rows at once.
function currentStars() {
  const m = window.location.pathname.match(/^\/stars\/([0-5](?:,[0-5])*)$/);
  return m ? m[1].split(',').map(Number) : [];
}

function renderSidebar() {
  const path = window.location.pathname;
  const { folders, loose } = shell.playlists;
  const starred = currentStars();

  const library = [
    { href: '/', label: 'Start', iconName: 'home' },
    { href: '/tracks', label: 'Alle Songs', iconName: 'music' },
    { href: '/artists', label: 'Interpreten', iconName: 'user' },
    { href: '/albums', label: 'Alben', iconName: 'disc' },
    { href: '/genres', label: 'Genres', iconName: 'tag' },
  ]
    .map((item) => navItem({ ...item, active: path === item.href }))
    .join('');

  // Spoken word is its own group because it is its own library: nothing in it is
  // browsed by interpret, album or genre, and nothing in it is rated.
  const spoken = [
    { href: '/podcasts', label: 'Podcasts', iconName: 'mic' },
    { href: '/audiobooks', label: 'Hörbücher', iconName: 'book' },
    { href: '/audiodramas', label: 'Hörspiele', iconName: 'mic' },
  ]
    .map((item) => navItem({ ...item, active: path.startsWith(item.href) }))
    .join('');

  // A group of its own rather than a fourth line under Hörspiele: a book is
  // read, not listened to, and the gap is what says so.
  const reading = navItem({
    href: '/ebooks',
    label: 'E-Books',
    iconName: 'book-open',
    active: path.startsWith('/ebooks'),
  });

  // One entry for both, right under E-Books; the page splits them into tabs.
  const watching = navItem({
    href: '/videos',
    label: 'Filme & Serien',
    iconName: 'film',
    active: ['/videos', '/movies', '/shows', '/collections', '/people'].some((p) => path.startsWith(p)),
  });

  const starItems = [5, 4, 3, 2, 1]
    .map((n) =>
      `<a class="nav-item${starred.includes(n) ? ' active' : ''}" href="/stars/${n}" data-link>
        ${starRow(n)}
        <span class="nav-label sr-only">${n} ${n === 1 ? 'Stern' : 'Sterne'}</span>
        <span class="nav-count push-right">${fmt.number(shell.starCounts[n] || 0)}</span>
      </a>`
    )
    // Everything still waiting for a rating. Written out instead of drawn as
    // five empty stars, which would read like "one star" at a glance.
    .concat(
      navItem({
        href: '/stars/0',
        label: 'Nicht bewertet',
        iconName: 'star-outline',
        count: shell.starCounts[0] || 0,
        active: starred.includes(0),
      })
    )
    .join('');

  // A pinned list wears the pin instead of the list icon (it already sits on
  // top), a temporary dynamic list the ring of its remaining day.
  const playlistIcon = (p) => {
    if (p.expiresAt) return `<span class="mini-ring" data-expires="${esc(p.expiresAt)}" aria-hidden="true"></span>`;
    return icon(p.pinned ? 'pin' : p.dynamic ? 'filter' : 'list', 17);
  };
  const playlistItem = (p) =>
    `<a class="nav-item playlist-item${path === `/playlists/${p.id}` ? ' active' : ''}"
        href="/playlists/${p.id}" data-link draggable="true" data-playlist="${p.id}">
      ${playlistIcon(p)}
      <span class="nav-label">${esc(p.name)}</span>
      <span class="nav-count">${fmt.number(p.trackCount)}</span>
    </a>`;

  const folderBlocks = folders
    .map(
      (f) => `<div class="folder${collapsedFolders.has(f.id) ? ' collapsed' : ''}" data-folder="${f.id}">
        <div class="folder-row">
          <button type="button" class="nav-item" data-toggle-folder="${f.id}" data-drop-folder="${f.id}">
            <span class="folder-caret">${icon('chevron-down', 15)}</span>
            <span class="nav-label">${esc(f.name)}</span>
            <span class="nav-count">${fmt.number(f.playlists.length)}</span>
          </button>
          <button type="button" class="icon-btn icon-btn-sm" data-folder-menu="${f.id}"
            data-folder-name="${esc(f.name)}" aria-label="Ordner-Menü">${icon('more', 15)}</button>
        </div>
        <div class="folder-children">${f.playlists.map(playlistItem).join('')}</div>
      </div>`
    )
    .join('');

  const hasPlaylists = folders.length || loose.length;

  sidebarNav.innerHTML = `
    <nav class="nav-group">
      <div class="nav-group-head"><span class="rack-label">Bibliothek</span></div>
      ${library}
    </nav>

    <!-- No title and no blank head: the entries name themselves, and .nav-group's
         margin alone keeps this gap the same as every other. -->
    <nav class="nav-group">
      ${spoken}
    </nav>

    <nav class="nav-group">
      ${reading}
      ${watching}
    </nav>

    <nav class="nav-group">
      <div class="nav-group-head"><span class="rack-label">Bewertung</span></div>
      ${starItems}
    </nav>

    <nav class="nav-group">
      <div class="nav-group-head">
        <span class="rack-label">Playlists</span>
        <span class="inline-actions">
          <button type="button" class="icon-btn icon-btn-sm" data-new-folder aria-label="Neuer Ordner" title="Neuer Ordner">${icon('folder-plus', 15)}</button>
          <button type="button" class="icon-btn icon-btn-sm" data-new-playlist aria-label="Neue Playlist" title="Neue Playlist">${icon('plus', 15)}</button>
        </span>
      </div>
      ${folderBlocks}
      <div class="playlist-root" data-drop-root>${loose.map(playlistItem).join('')}</div>
      ${hasPlaylists ? '' : '<p class="sidebar-empty">Noch keine Playlist. Lege eine an oder importiere eine CSV-Datei.</p>'}
    </nav>`;

  renderTopLinks();
  paintRings();
}

// The day a temporary dynamic list has left, as a ring in the sidebar. Set
// through CSSOM because the CSP refuses a style attribute in the markup.
const expiredAsked = new Set();
function paintRings() {
  let expired = false;
  sidebarNav.querySelectorAll('[data-expires]').forEach((ring) => {
    const left = Math.max(0, Date.parse(ring.dataset.expires) - Date.now());
    ring.style.setProperty('--p', String(left / 86_400_000));
    if (!left && !expiredAsked.has(ring.dataset.expires)) {
      expiredAsked.add(ring.dataset.expires);
      expired = true;
    }
  });
  // The server drops an expired list on the next read, so asking once is
  // enough - and once only, or a clock ahead of the server's would loop.
  if (expired) refreshShell();
}
setInterval(paintRings, 30_000);

// Statistik and Einstellungen sit in the topbar because they are about the app,
// not the library. Below 560 px the account menu carries them.
const topStats = document.getElementById('top-stats');
const topSettings = document.getElementById('top-settings');

function renderTopLinks() {
  const path = window.location.pathname;
  topStats.innerHTML = `${icon('chart', 18)}<span class="top-link-label">Statistik</span>`;
  topStats.classList.toggle('active', path === '/stats' || path.startsWith('/stats/'));
  // Both kinds of notice in one number: the cog is the only place either of them
  // can be found from, and two badges on one icon would say nothing extra.
  const notices = (shell.issues || 0) + (shell.missing || 0);
  topSettings.innerHTML = `${icon('settings', 18)}${
    notices ? `<span class="nav-badge">${fmt.number(notices)}</span>` : ''
  }`;
  topSettings.classList.toggle('active', path === '/settings');
}

// Refetches the parts of the shell that other actions change.
async function refreshShell() {
  try {
    const data = await api.bootstrap();
    shell.playlists = data.playlists;
    shell.starCounts = data.stars;
    shell.issues = data.issues;
    shell.missing = data.missing;
    renderSidebar();
  } catch {
    // offline or logged out - the next navigation will surface it
  }
}

// --- Sidebar interactions ---------------------------------------------------

sidebarNav.addEventListener('click', async (e) => {
  const toggle = e.target.closest('[data-toggle-folder]');
  if (toggle) {
    const id = Number(toggle.dataset.toggleFolder);
    if (collapsedFolders.has(id)) collapsedFolders.delete(id);
    else collapsedFolders.add(id);
    localStorage.setItem('sonorus-folders-collapsed', JSON.stringify([...collapsedFolders]));
    renderSidebar();
    return;
  }

  if (e.target.closest('[data-new-playlist]')) {
    choosePlaylistKind();
    return;
  }

  if (e.target.closest('[data-new-folder]')) {
    promptText({
      title: 'Neuer Ordner',
      label: 'Name des Ordners',
      confirmLabel: 'Ordner anlegen',
      onSubmit: async (name) => {
        await api.createFolder(name);
        await refreshShell();
        toast('Ordner angelegt.');
      },
    });
    return;
  }

  const folderMenu = e.target.closest('[data-folder-menu]');
  if (folderMenu) {
    const id = Number(folderMenu.dataset.folderMenu);
    const name = folderMenu.dataset.folderName;
    const rect = folderMenu.getBoundingClientRect();
    contextMenu(rect.left, rect.bottom + 4, [
      {
        label: 'Umbenennen',
        icon: 'edit',
        onSelect: () =>
          promptText({
            title: 'Ordner umbenennen',
            label: 'Name',
            value: name,
            confirmLabel: 'Speichern',
            onSubmit: async (value) => {
              await api.renameFolder(id, value);
              await refreshShell();
            },
          }),
      },
      {
        label: 'Ordner löschen',
        icon: 'trash',
        danger: true,
        onSelect: async () => {
          const ok = await confirmDialog({
            title: 'Ordner löschen',
            message: `Der Ordner "${name}" wird gelöscht. Die Playlists darin bleiben erhalten und rutschen nach oben in die Liste.`,
            confirmLabel: 'Ordner löschen',
          });
          if (!ok) return;
          await api.deleteFolder(id);
          await refreshShell();
          toast('Ordner gelöscht.');
        },
      },
    ]);
  }
});

// Right-click a playlist in the sidebar for rename/delete.
sidebarNav.addEventListener('contextmenu', (e) => {
  const link = e.target.closest('a[href^="/playlists/"]');
  if (!link) return;
  e.preventDefault();
  const id = Number(link.getAttribute('href').split('/').pop());
  const name = link.querySelector('.nav-label').textContent;
  playlistMenu(e.clientX, e.clientY, id, name);
});

// Where a playlist currently sits: its folder (null = top level) and the list
// it is part of. Both are needed to work out a new order after a drag.
function locatePlaylist(id) {
  for (const folder of shell.playlists.folders) {
    const playlist = folder.playlists.find((p) => p.id === id);
    if (playlist) return { playlist, folderId: folder.id, list: folder.playlists };
  }
  const playlist = shell.playlists.loose.find((p) => p.id === id);
  return playlist ? { playlist, folderId: null, list: shell.playlists.loose } : null;
}

async function setPinned(id, pinned) {
  try {
    await api.updatePlaylist(id, { pinned });
    await refreshShell();
    if (window.location.pathname === `/playlists/${id}`) render();
  } catch (err) {
    toast(errorText(err), 'err');
  }
}

function playlistMenu(x, y, id, name) {
  const folders = shell.playlists.folders;
  const found = locatePlaylist(id);
  const pinned = !!(found && found.playlist.pinned);

  const items = [
    {
      label: pinned ? 'Nicht mehr anpinnen' : 'Anpinnen',
      icon: 'pin',
      onSelect: () => setPinned(id, !pinned),
    },
    {
      label: 'Umbenennen',
      icon: 'edit',
      onSelect: () =>
        promptText({
          title: 'Playlist umbenennen',
          label: 'Name',
          value: name,
          confirmLabel: 'Speichern',
          onSubmit: async (value) => {
            await api.updatePlaylist(id, { name: value });
            await refreshShell();
            if (window.location.pathname === `/playlists/${id}`) render();
          },
        }),
    },
  ];

  if (folders.length) {
    items.push({
      label: 'In Ordner verschieben …',
      icon: 'folder',
      onSelect: () => promptFolderTarget(id),
    });
  }

  items.push(null, {
    label: 'Playlist löschen',
    icon: 'trash',
    danger: true,
    onSelect: async () => {
      const ok = await confirmDialog({
        title: 'Playlist löschen',
        message: `Die Playlist "${name}" wird gelöscht. Die Songs selbst bleiben in deiner Bibliothek. Das lässt sich nicht rückgängig machen.`,
        confirmLabel: 'Playlist löschen',
      });
      if (!ok) return;
      await api.deletePlaylist(id);
      await refreshShell();
      if (window.location.pathname === `/playlists/${id}`) navigate('/');
      toast('Playlist gelöscht.');
    },
  });

  contextMenu(x, y, items);
}

function promptFolderTarget(playlistId) {
  const options = [{ id: null, name: 'Kein Ordner (oberste Ebene)' }, ...shell.playlists.folders];
  modal({
    title: 'In Ordner verschieben',
    body: `<div class="picker-list">${options
      .map(
        (f) => `<button type="button" class="picker-item" data-folder="${f.id ?? ''}">
            ${icon(f.id ? 'folder' : 'list', 16)}<span>${esc(f.name)}</span>
          </button>`
      )
      .join('')}</div>`,
    onOpen(root) {
      root.querySelectorAll('[data-folder]').forEach((b) =>
        b.addEventListener('click', async () => {
          const value = b.dataset.folder;
          closeModal();
          await api.updatePlaylist(playlistId, { folderId: value ? Number(value) : null });
          await refreshShell();
        })
      );
    },
  });
}

// --- Dragging playlists in the sidebar --------------------------------------
// What gets sent is the new order of the whole target list, so dropping into
// another folder is the same operation as reordering.

let playlistDrag = null;

function clearDropMarks() {
  sidebarNav
    .querySelectorAll('.drop-above, .drop-below, .drop-target')
    .forEach((node) => node.classList.remove('drop-above', 'drop-below', 'drop-target'));
}

function endPlaylistDrag() {
  clearDropMarks();
  sidebarNav.querySelectorAll('.dragging').forEach((node) => node.classList.remove('dragging'));
  playlistDrag = null;
}

sidebarNav.addEventListener('dragstart', (e) => {
  const item = e.target.closest('[data-playlist]');
  if (!item) return;
  playlistDrag = Number(item.dataset.playlist);
  item.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(playlistDrag));
});

sidebarNav.addEventListener('dragover', (e) => {
  if (playlistDrag === null) return;
  const item = e.target.closest('[data-playlist]');
  const container = e.target.closest('[data-drop-folder], [data-drop-root]');
  if (!item && !container) return;

  e.preventDefault();
  clearDropMarks();
  if (item) {
    if (Number(item.dataset.playlist) === playlistDrag) return;
    const rect = item.getBoundingClientRect();
    item.classList.add(e.clientY > rect.top + rect.height / 2 ? 'drop-below' : 'drop-above');
  } else {
    container.classList.add('drop-target');
  }
});

sidebarNav.addEventListener('dragend', endPlaylistDrag);

sidebarNav.addEventListener('drop', async (e) => {
  if (playlistDrag === null) return;
  const item = e.target.closest('[data-playlist]');
  const folder = e.target.closest('[data-drop-folder]');
  const root = e.target.closest('[data-drop-root]');
  if (!item && !folder && !root) return;
  e.preventDefault();

  const dragged = playlistDrag;
  const source = locatePlaylist(dragged);
  endPlaylistDrag();
  if (!source) return;

  let folderId = null;
  let list;
  let index;

  if (item) {
    const targetId = Number(item.dataset.playlist);
    if (targetId === dragged) return;
    const target = locatePlaylist(targetId);
    if (!target) return;
    folderId = target.folderId;
    list = target.list.filter((p) => p.id !== dragged);
    const rect = item.getBoundingClientRect();
    index = list.findIndex((p) => p.id === targetId) + (e.clientY > rect.top + rect.height / 2 ? 1 : 0);
  } else if (folder) {
    folderId = Number(folder.dataset.dropFolder);
    const target = shell.playlists.folders.find((f) => f.id === folderId);
    if (!target) return;
    list = target.playlists.filter((p) => p.id !== dragged);
    index = list.length;
  } else {
    list = shell.playlists.loose.filter((p) => p.id !== dragged);
    index = list.length;
  }

  list.splice(index, 0, source.playlist);
  // Pinned lists stay on top, so the order that is sent has to say so too -
  // the server sorts by it, and the sidebar would jump right after the drop
  // otherwise. Array.prototype.sort is stable, so the drag order survives.
  const ids = [...list].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)).map((p) => p.id);

  try {
    await api.reorderPlaylists(folderId, ids);
    await refreshShell();
  } catch (err) {
    toast(errorText(err), 'err');
  }
});

// --- Editing what the files cannot answer ------------------------------------
// The music folder is read-only, so every edit here changes the library and not
// the files - which the dialogs say out loud, because it is not obvious.

// No word about the aspect ratio: a non-square picture is dragged into place,
// with its own hint (see wireCoverField).
const COVER_HINT = 'JPG, PNG oder WebP. Große Bilder werden automatisch verkleinert.';
// As exact as it is known: a day, a month or a bare year are all valid, because
// that is all some files say. Everywhere but the album page it is the year that
// is printed anyway.
const DATE_HINT = 'Tag, Monat oder nur Jahr: 17.05.2013, 05.2013 oder 2013.';
const EDIT_NOTE = `<p class="panel-hint">Änderungen gelten nur in Sonorus - deine Dateien im
  Musikordner werden nicht angefasst. Ein späterer Scan überschreibt sie nicht mehr.</p>`;

// The picture picker shared by the album, artist and single dialogs.
function coverField(name, { label, cover, title, hint = COVER_HINT }) {
  return `<div class="cover-edit">
      <div class="cover-edit-art" id="${name}-preview">${art(cover, title)}</div>
      <div class="cover-edit-side">
        <div class="setting-label">${esc(label)}</div>
        <p class="panel-hint">${esc(hint)}</p>
        <p class="panel-hint" id="${name}-move" hidden></p>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-pick-cover>Bild wählen</button>
          <button type="button" class="btn btn-quiet btn-sm" data-drop-cover>Entfernen</button>
        </div>
        <input type="file" id="${name}-input" accept="image/jpeg,image/png,image/webp" hidden />
      </div>
    </div>`;
}

// Scaled down before upload: a phone photo plus base64 overhead exceeds the
// reverse proxy's body limit (nginx defaults to 1 MB) before Express sees it.
// Re-encoding as JPEG also gives the server a type it always accepts.
const MAX_COVER_EDGE = 1000;
const COVER_QUALITY = 0.85;

// Decodes the file once and hands the downscaled canvas back. Every square the
// user drags to is then cut out of it, so the picture is read and scaled exactly
// once, however often the frame is moved.
async function loadCover(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_COVER_EDGE / Math.max(bitmap.width, bitmap.height));

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);

  const ctx = canvas.getContext('2d');
  // JPEG has no transparency: without a background a transparent PNG goes black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

// `fx`/`fy` place the square on the picture (0 = left/top, 1 = right/bottom).
// The crop is baked into the stored file because the Android notification's
// artwork cannot take a CSS offset.
function cropCover(source, fx, fy) {
  const edge = Math.min(source.width, source.height);
  const canvas = document.createElement('canvas');
  canvas.width = edge;
  canvas.height = edge;
  canvas.getContext('2d').drawImage(
    source,
    Math.round(fx * (source.width - edge)), Math.round(fy * (source.height - edge)), edge, edge,
    0, 0, edge, edge
  );

  const url = canvas.toDataURL('image/jpeg', COVER_QUALITY);
  return { type: 'image/jpeg', data: url.slice(url.indexOf(',') + 1) };
}

// Reports every pick back through `onPick`: null for "remove it", an object for
// a new picture. Until it fires, the caller leaves the cover alone.
function wireCoverField(root, name, title, onPick) {
  const input = root.querySelector(`#${name}-input`);
  const preview = root.querySelector(`#${name}-preview`);
  const moveHint = root.querySelector(`#${name}-move`);

  // The picked picture, downscaled once, plus where its square sits.
  let source = null;
  let fx = 0.5;
  let fy = 0.5;

  // `object-fit: cover` plus this offset shows exactly the square `cropCover`
  // cuts, so the frame is the preview. Written through the CSSOM because the CSP
  // blocks style attributes.
  const place = () => {
    const img = preview.querySelector('img');
    if (img) img.style.objectPosition = `${fx * 100}% ${fy * 100}%`;
  };

  const movable = () => source && source.width !== source.height;
  const commit = () => onPick(cropCover(source, fx, fy));

  root.querySelector('[data-pick-cover]').addEventListener('click', () => input.click());
  root.querySelector('[data-drop-cover]').addEventListener('click', () => {
    onPick(null);
    source = null;
    preview.classList.remove('movable');
    moveHint.hidden = true;
    preview.innerHTML = art(null, title);
  });

  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      source = await loadCover(file);
    } catch {
      return toast('Das Bild konnte nicht gelesen werden. Erlaubt sind JPG, PNG und WebP.', 'err');
    }
    fx = 0.5;
    fy = 0.5;
    commit();

    // The whole picture in the frame, not the crop - the part outside the square
    // is what the drag brings in. The CSP allows data: for images.
    const url = source.toDataURL('image/jpeg', COVER_QUALITY);
    preview.innerHTML = `<img src="${esc(url)}" alt="" draggable="false" />`;
    place();

    // A square picture hides nothing, so there is nothing to drag.
    preview.classList.toggle('movable', movable());
    moveHint.hidden = !movable();
    if (movable()) {
      moveHint.textContent = source.width > source.height
        ? 'Bild nach links oder rechts ziehen, um den quadratischen Ausschnitt zu wählen.'
        : 'Bild nach oben oder unten ziehen, um den quadratischen Ausschnitt zu wählen.';
    }
  });

  // Pointer capture keeps every listener on the frame itself, so the modal takes
  // them with it when it closes - a window listener would outlive the dialog.
  let from = null;

  preview.addEventListener('dragstart', (e) => e.preventDefault());

  preview.addEventListener('pointerdown', (e) => {
    if (!movable()) return;
    from = { x: e.clientX, y: e.clientY, fx, fy };
    preview.setPointerCapture(e.pointerId);
    preview.classList.add('dragging');
  });

  preview.addEventListener('pointermove', (e) => {
    if (!from) return;
    // The picture follows the pointer one to one, so the travel is exactly the
    // part that is hidden: the size it is displayed at minus the square frame.
    const frame = preview.clientWidth;
    const spanX = frame * (source.width / source.height - 1);
    const spanY = frame * (source.height / source.width - 1);
    if (spanX > 0) fx = Math.max(0, Math.min(1, from.fx - (e.clientX - from.x) / spanX));
    if (spanY > 0) fy = Math.max(0, Math.min(1, from.fy - (e.clientY - from.y) / spanY));
    place();
  });

  const release = () => {
    if (!from) return;
    from = null;
    preview.classList.remove('dragging');
    commit();
  };
  preview.addEventListener('pointerup', release);
  preview.addEventListener('pointercancel', release);
}

// "Album bearbeiten": release date, genres and cover art. Everything the folder
// structure does not decide and the file cannot be asked about reliably.
async function editAlbumDialog(albumId) {
  let album;
  try {
    album = (await api.album(albumId)).album;
  } catch (err) {
    return toast(errorText(err), 'err');
  }

  // The album's own list once it has one, the union of its songs' before that -
  // the server decides which, so both clients show the same thing.
  const genres = album.genres.join(', ');
  // undefined = leave the cover alone, null = remove it, object = a new one.
  let cover;

  modal({
    title: 'Album bearbeiten',
    body: `<form id="album-form">
        ${coverField('al-cover', { label: 'Albumcover', cover: album.cover, title: album.title })}
        <div class="field">
          <label for="al-date">Datum</label>
          <input type="text" id="al-date" inputmode="numeric"
                 value="${esc(fmt.releaseDateInput(album.releaseDate))}" placeholder="z. B. 17.05.2013" />
          <p class="panel-hint">${DATE_HINT}</p>
        </div>
        <div class="field">
          <label for="al-genres">Genres</label>
          <input type="text" id="al-genres" value="${esc(genres)}" placeholder="Rock, Indie Pop" />
          <p class="panel-hint">Mehrere durch Komma trennen. Gilt für alle Songs des Albums, auch für
            später hinzugefügte.</p>
        </div>
        ${EDIT_NOTE}
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="album-form" class="btn btn-primary">Speichern</button>`,
    onOpen(root) {
      wireCoverField(root, 'al-cover', album.title, (picked) => {
        cover = picked;
      });

      root.querySelector('#album-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const patch = {
          date: root.querySelector('#al-date').value.trim(),
          genres: root.querySelector('#al-genres').value,
        };
        if (cover !== undefined) patch.cover = cover;
        try {
          await api.updateAlbum(albumId, patch);
          closeModal();
          toast('Album gespeichert.');
          await refreshShell();
          render();
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

// "Autor bearbeiten": the picture only. Not shared with the artist dialog: an
// author is not an interpret, and the two would split once one grows a field.
// Heard and read books share the `authors` table; only the endpoint differs.
async function editAuthorDialog(authorId, base = 'audiobooks') {
  const isEbook = base === 'ebooks';
  let author;
  try {
    author = isEbook
      ? (await api.ebookAuthor(authorId)).author
      : (await api.spokenAuthor(base, authorId)).author;
  } catch (err) {
    return toast(errorText(err), 'err');
  }

  let cover;

  modal({
    title: 'Autor bearbeiten',
    body: `<form id="author-form">
        ${coverField('au-cover', {
          label: 'Profilbild',
          cover: author.cover,
          title: author.name,
          hint: `${COVER_HINT} Ohne eigenes Bild zeigt Sonorus das Cover eines Titels.`,
        })}
        <p class="panel-hint">Der Name kommt aus dem Ordnernamen und lässt sich hier nicht ändern -
          ein späterer Scan würde ihn ohnehin wieder von der Festplatte lesen.</p>
        ${EDIT_NOTE}
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="author-form" class="btn btn-primary">Speichern</button>`,
    onOpen(root) {
      wireCoverField(root, 'au-cover', author.name, (picked) => {
        cover = picked;
      });

      root.querySelector('#author-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (cover === undefined) return closeModal();
        try {
          if (isEbook) await api.updateEbookAuthor(authorId, { cover });
          else await api.updateAuthor(base, authorId, { cover });
          closeModal();
          toast('Profilbild gespeichert.');
          render();
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

/**
 * "E-Book bearbeiten": the year only. The rest comes from the folder names and
 * the EPUB; the year is what an EPUB often has wrong and what a shelf sorts by.
 */
async function editEbookDialog(bookId) {
  let book;
  try {
    book = (await api.ebook(bookId)).book;
  } catch (err) {
    return toast(errorText(err), 'err');
  }

  modal({
    title: 'E-Book bearbeiten',
    body: `<form id="ebook-form">
        <div class="field">
          <label for="eb-date">Erscheinungsdatum</label>
          <input type="text" id="eb-date" inputmode="numeric"
                 value="${esc(fmt.releaseDateInput(book.releaseDate))}" placeholder="z. B. 2020" />
          <p class="panel-hint">${DATE_HINT}</p>
        </div>
        <p class="panel-hint">Titel, Autor, Cover und Klappentext kommen aus der EPUB-Datei und den
          Ordnernamen - ein späterer Scan würde sie ohnehin wieder von dort lesen.</p>
        ${EDIT_NOTE}
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="ebook-form" class="btn btn-primary">Speichern</button>`,
    onOpen(root) {
      root.querySelector('#ebook-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api.updateEbook(bookId, { date: root.querySelector('#eb-date').value.trim() });
          closeModal();
          toast('E-Book gespeichert.');
          render();
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

// "Hörbuch bearbeiten": corrects narrator and date, which are read from the file
// (`composer`, `date`). The date tag often holds only a bare year.
async function editBookDialog(bookId, base = 'audiobooks') {
  let book;
  try {
    book = (await api.spokenBook(base, bookId)).book;
  } catch (err) {
    return toast(errorText(err), 'err');
  }

  // A radio play has a cast, not a narrator, so the field is left out entirely.
  const isDrama = base === 'audiodramas';

  modal({
    title: isDrama ? 'Hörspiel bearbeiten' : 'Hörbuch bearbeiten',
    body: `<form id="book-form">
        ${
          isDrama
            ? ''
            : `<div class="field">
          <label for="bk-narrator">Sprecher</label>
          <input type="text" id="bk-narrator" value="${esc(book.narrator)}" placeholder="z. B. Simon Jäger" />
          <p class="panel-hint">Steht als „Gesprochen von“ auf der Buchseite. Mehrere durch Komma
            trennen. Leer lassen blendet die Zeile aus.</p>
        </div>`
        }
        <div class="field">
          <label for="bk-date">Erscheinungsdatum</label>
          <input type="text" id="bk-date" inputmode="numeric"
                 value="${esc(fmt.releaseDateInput(book.releaseDate))}" placeholder="z. B. 26.10.2016" />
          <p class="panel-hint">${DATE_HINT}</p>
        </div>
        <p class="panel-hint">Titel und Autor kommen aus den Ordnernamen und lassen sich hier nicht
          ändern - ein späterer Scan würde sie ohnehin wieder von der Festplatte lesen.</p>
        ${isDrama ? '<p class="panel-hint">Ein Hörspiel hat eine Besetzung statt eines Sprechers, deshalb steht hier keine „Gesprochen von“-Zeile.</p>' : ''}
        ${EDIT_NOTE}
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="book-form" class="btn btn-primary">Speichern</button>`,
    onOpen(root) {
      root.querySelector('#book-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api.updateBook(base, bookId, {
            narrator: root.querySelector('#bk-narrator')?.value ?? '',
            date: root.querySelector('#bk-date').value.trim(),
          });
          closeModal();
          toast(isDrama ? 'Hörspiel gespeichert.' : 'Hörbuch gespeichert.');
          render();
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

// "Interpret bearbeiten": the profile picture, and nothing else. The name is
// the name of the folder, so editing it would last until the next scan.
async function editArtistDialog(artistId) {
  let artist;
  try {
    artist = (await api.artist(artistId)).artist;
  } catch (err) {
    return toast(errorText(err), 'err');
  }

  let cover;

  modal({
    title: 'Interpret bearbeiten',
    body: `<form id="artist-form">
        ${coverField('ar-cover', {
          label: 'Profilbild',
          cover: artist.cover,
          title: artist.name,
          hint: `${COVER_HINT} Ohne eigenes Bild zeigt Sonorus das Cover eines Albums.`,
        })}
        <p class="panel-hint">Der Name kommt aus dem Ordnernamen und lässt sich hier nicht ändern -
          ein späterer Scan würde ihn ohnehin wieder von der Festplatte lesen.</p>
        ${EDIT_NOTE}
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="artist-form" class="btn btn-primary">Speichern</button>`,
    onOpen(root) {
      wireCoverField(root, 'ar-cover', artist.name, (picked) => {
        cover = picked;
      });

      root.querySelector('#artist-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (cover === undefined) return closeModal();
        try {
          await api.updateArtist(artistId, { cover });
          closeModal();
          toast('Profilbild gespeichert.');
          render();
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

// "Single bearbeiten": cover art, release date and genres. A song inside an
// album takes all three from its album, so this is only offered for the files
// that belong to none - they have nothing else to carry them.
function editSingleDialog(track) {
  let cover;

  modal({
    title: 'Single bearbeiten',
    body: `<form id="single-form">
        ${coverField('tr-cover', { label: 'Cover', cover: track.cover, title: track.title })}
        <div class="field">
          <label for="tr-date">Datum von „${esc(track.title)}“</label>
          <input type="text" id="tr-date" inputmode="numeric"
                 value="${esc(fmt.releaseDateInput(track.releaseDate))}" placeholder="z. B. 17.05.2013" />
          <p class="panel-hint">${DATE_HINT} Leer lassen, um das Datum zu entfernen.</p>
        </div>
        <div class="field">
          <label for="tr-genres">Genres</label>
          <input type="text" id="tr-genres" value="${esc(track.genres.join(', '))}" placeholder="Rock, Indie Pop" />
          <p class="panel-hint">Mehrere durch Komma trennen. Leer lassen, um die Genres zu entfernen.</p>
        </div>
        ${EDIT_NOTE}
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="single-form" class="btn btn-primary">Speichern</button>`,
    onOpen(root) {
      wireCoverField(root, 'tr-cover', track.title, (picked) => {
        cover = picked;
      });

      root.querySelector('#single-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const patch = {
          date: root.querySelector('#tr-date').value.trim(),
          genres: root.querySelector('#tr-genres').value,
        };
        if (cover !== undefined) patch.cover = cover;
        try {
          await api.updateTrack(track.id, patch);
          closeModal();
          toast('Single gespeichert.');
          render();
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

// "Bewerten": the stars at a size a thumb can hit. On a narrow screen the
// track list has no room for the rating column, so the row menu is the only way
// to a rating there - and this dialog is what it opens.
function rateDialog(track) {
  modal({
    title: 'Bewerten',
    body: `<p class="panel-hint">${esc(track.title)} · ${esc(track.artist)}</p>
      <div class="rate-picker">${stars(track.stars, track.id)}</div>
      <p class="panel-hint">Noch einmal auf die aktuelle Bewertung tippen entfernt sie wieder.</p>`,
    footer: '<button type="button" class="btn btn-ghost" data-close>Schließen</button>',
    onOpen(root) {
      // The delegated star handler sits on #content, which this dialog is not
      // part of, so it wires its own.
      root.querySelector('.rate-picker').addEventListener('click', (e) => {
        const star = e.target.closest('[data-rate]');
        if (!star) return;
        closeModal();
        rate(track.id, Number(star.dataset.rate));
      });
    },
  });
}

// A small single-field dialog, used for every "give this a name" case. The one
// kind of dialog that exists to be typed into, so this one asks for the field
// (and the phone's keyboard with it) even on a touch screen.
function promptText({ title, label, value = '', confirmLabel = 'Anlegen', onSubmit }) {
  modal({
    title,
    autofocus: true,
    body: `<form id="prompt-form">
        <div class="field">
          <label for="prompt-input">${esc(label)}</label>
          <input type="text" id="prompt-input" value="${esc(value)}" required />
        </div>
      </form>`,
    footer: `<button type="button" class="btn btn-ghost" data-close>Abbrechen</button>
             <button type="submit" form="prompt-form" class="btn btn-primary">${esc(confirmLabel)}</button>`,
    onOpen(root) {
      const input = root.querySelector('#prompt-input');
      input.select();
      root.querySelector('#prompt-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        closeModal();
        try {
          await onSubmit(text);
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

// The plus in the sidebar: an ordinary list asks for a name, a dynamic one is
// created at once and named by its filters.
function choosePlaylistKind() {
  modal({
    title: 'Neue Playlist',
    body: `<button type="button" class="picker-item" data-kind="plain">
        ${icon('list', 17)}<span>Normale Playlist<span class="picker-sub">Songs fügst du selbst hinzu.</span></span>
      </button>
      <button type="button" class="picker-item" data-kind="dynamic">
        ${icon('filter', 17)}<span>Dynamische Playlist<span class="picker-sub">Füllt sich aus Filtern und hält einen Tag.</span></span>
      </button>`,
    onOpen(root) {
      root.querySelector('[data-kind="plain"]').addEventListener('click', () => {
        closeModal();
        promptPlaylist();
      });
      root.querySelector('[data-kind="dynamic"]').addEventListener('click', async () => {
        closeModal();
        try {
          const res = await api.createDynamicPlaylist();
          shell.playlists = res.tree;
          navigate(`/playlists/${res.playlist.id}`);
        } catch (err) {
          toast(errorText(err), 'err');
        }
      });
    },
  });
}

function promptPlaylist(trackIds) {
  promptText({
    title: 'Neue Playlist',
    label: 'Name der Playlist',
    confirmLabel: 'Playlist anlegen',
    onSubmit: async (name) => {
      const res = await api.createPlaylist(name);
      if (trackIds && trackIds.length) {
        await api.addToPlaylist(res.playlist.id, trackIds);
        toast(`${fmt.plural(trackIds.length, 'Song', 'Songs')} zu „${name}" hinzugefügt.`);
      } else {
        toast('Playlist angelegt.');
      }
      await refreshShell();
    },
  });
}

// "Zu Playlist hinzufügen": pick an existing list, or create one on the spot.
// The player's plus switches `create` off: there the dialog is one decision.
function addToPlaylistDialog(trackIds, { create = true } = {}) {
  // A dynamic list is made of its filters, so a song cannot be put into one.
  const all = [
    ...shell.playlists.folders.flatMap((f) => f.playlists.map((p) => ({ ...p, folder: f.name }))),
    ...shell.playlists.loose.map((p) => ({ ...p, folder: '' })),
  ].filter((p) => !p.dynamic);

  modal({
    title: `${fmt.plural(trackIds.length, 'Song', 'Songs')} hinzufügen`,
    body: `${
        create
          ? `<button type="button" class="picker-item" data-create>
              ${icon('plus-circle', 17)}<span>Neue Playlist …</span>
            </button>
            ${all.length ? '<div class="dropdown-sep"></div>' : ''}`
          : ''
      }
      ${
        all.length
          ? ''
          : '<p class="panel-hint">Du hast noch keine Playlist. Leg eine über das Menü eines Songs an.</p>'
      }
      <div class="picker-list">${all
        .map(
          (p) => `<button type="button" class="picker-item" data-playlist="${p.id}">
              ${icon('list', 16)}
              <span>${esc(p.name)}${p.folder ? ` <span class="muted">· ${esc(p.folder)}</span>` : ''}</span>
              <span class="count">${fmt.number(p.trackCount)}</span>
            </button>`
        )
        .join('')}</div>`,
    onOpen(root) {
      const createBtn = root.querySelector('[data-create]');
      if (createBtn) {
        createBtn.addEventListener('click', () => {
          closeModal();
          promptPlaylist(trackIds);
        });
      }
      root.querySelectorAll('[data-playlist]').forEach((b) =>
        b.addEventListener('click', async () => {
          const id = Number(b.dataset.playlist);
          const name = all.find((p) => p.id === id)?.name || '';
          closeModal();
          try {
            let res = await api.addToPlaylist(id, trackIds, { checkDuplicates: true });
            if (res.duplicates?.length) {
              const again = await confirmDialog({
                title: 'Schon in der Playlist',
                message:
                  trackIds.length === 1
                    ? `Der Song ist schon in „${name}".`
                    : `${fmt.plural(res.duplicates.length, 'Song', 'Songs')} davon ${res.duplicates.length === 1 ? 'ist' : 'sind'} schon in „${name}".`,
                confirmLabel: 'Nochmal hinzufügen',
                danger: false,
              });
              if (!again) return;
              res = await api.addToPlaylist(id, trackIds);
            }
            toast(`${fmt.plural(res.added, 'Song', 'Songs')} hinzugefügt.`);
            await refreshShell();
            if (window.location.pathname === `/playlists/${id}`) render();
          } catch (err) {
            toast(errorText(err), 'err');
          }
        })
      );
    },
  });
}

// ============================================================================
// Content interactions
// ============================================================================

// The identity of the list on screen, handed to the player when something is
// put on from here: it is what tells a row later whether the song it shows is
// playing *from this list* or from another one that happens to hold it too.
function currentSourceKey() {
  return window.location.pathname;
}

// A random run is filed under its own key, so "Weiterhören" can offer it again.
async function startRandomRun(unrated) {
  try {
    const { tracks } = await api.shuffle(300, unrated);
    if (!tracks.length) {
      return toast(unrated ? 'Alles ist bewertet.' : 'Hier gibt es nichts zum Abspielen.');
    }
    if (!player.state.shuffle) player.setShuffle(true);
    player.playTracks(tracks, 0, unrated ? 'Unbewertete' : 'Zufallsmix', unrated ? 'shuffle-unrated' : 'shuffle');
  } catch (err) {
    toast(errorText(err), 'err');
  }
}

// The list behind a "Weiterhören" key; the keys are the paths of these pages.
async function tracksForSource(key) {
  const [kind, id, sub, stars] = key.split('/');
  if (kind === 'albums') return (await api.album(id)).album.tracks;
  if (kind === 'playlists') return (await api.playlist(id)).tracks;
  if (kind === 'genres') return (await api.genre(id)).genre.tracks;
  if (kind === 'stars') return (await api.starred(id)).tracks;
  if (kind === 'tracks') {
    const saved = shell.prefs.trackSort || {};
    return (await api.tracks({ sort: saved.key || 'title', dir: saved.dir || 'asc' })).tracks;
  }
  if (kind === 'artists') {
    const { artist } = await api.artist(id);
    if (sub === 'singles') return artist.singles;
    if (sub === 'stars') {
      const wanted = stars.split(',').map(Number);
      return artist.tracks.filter((t) => wanted.includes(t.stars || 0));
    }
    return artist.tracks;
  }
  return [];
}

// Loads the track list behind a "play this collection" button.
async function tracksFor(el) {
  // The search page holds songs and podcast episodes in one list; the button
  // under "Songs" means the songs, so it says how far its own section reaches.
  if (el.dataset.playLimit) return view.tracks.slice(0, Number(el.dataset.playLimit));
  // "Weiterhören": one episode, picked out of the list the page already has.
  if (el.dataset.playEpisode) {
    const found = view.tracks.find((t) => String(t.id) === el.dataset.playEpisode);
    return found ? [found] : [];
  }
  if (el.dataset.playAlbum) return (await api.album(el.dataset.playAlbum)).album.tracks;
  if (el.dataset.playSingles) return (await api.artist(el.dataset.playSingles)).artist.singles;
  if (el.dataset.playGenre) return (await api.genre(el.dataset.playGenre)).genre.tracks;
  if (el.dataset.playTrack) {
    const found = view.tracks.find((t) => String(t.id) === el.dataset.playTrack);
    return found ? [found] : (await api.tracksByIds([Number(el.dataset.playTrack)])).tracks;
  }
  return view.tracks;
}

content.addEventListener('click', async (e) => {
  // The tap that ended a long press has already opened the track's menu.
  if (pressHandled) {
    pressHandled = false;
    return;
  }

  // Tiles or rows, per collection. The choice is saved on the account and the
  // page is drawn again from it - the same replace-in-place the album sort does,
  // because seeing the same list differently is not a place in the history.
  const viewBtn = e.target.closest('[data-collection-view]');
  if (viewBtn) {
    e.preventDefault();
    const key = viewBtn.dataset.collectionView;
    setPref('collectionView', { ...(shell.prefs.collectionView || {}), [key]: viewBtn.dataset.viewValue });
    navigate(`${window.location.pathname}${window.location.search}`, { replace: true });
    return;
  }

  // Star rating
  const star = e.target.closest('[data-rate]');
  if (star) {
    e.preventDefault();
    await rate(Number(star.dataset.trackId), Number(star.dataset.rate));
    return;
  }

  // Play a specific row. On a touch screen the whole row is that button: the
  // number column is 30 px wide, and the play symbol in it only appears under a
  // pointer that a phone does not have.
  const rowPlay =
    e.target.closest('[data-play-index]') ||
    (touch.matches && !e.target.closest('a, button')
      ? e.target.closest('.track-row.item:not(.missing)')
      : null);
  if (rowPlay) {
    const index = Number(rowPlay.dataset.playIndex ?? rowPlay.dataset.index);
    const track = view.tracks[index];
    if (!track) return;
    if (player.currentTrack() && player.currentTrack().id === track.id) {
      player.toggle();
    } else {
      player.playTracks(view.tracks, index, pageName(), currentSourceKey());
    }
    return;
  }

  // "Weiterhören" on the home page: the list again, under its own key so it stays the same tile.
  const resume = e.target.closest('[data-play-source]');
  if (resume) {
    e.preventDefault();
    e.stopPropagation();
    const key = resume.dataset.playSource;
    if (key === 'shuffle' || key === 'shuffle-unrated') return startRandomRun(key === 'shuffle-unrated');
    try {
      const list = (await tracksForSource(key)).filter((t) => !t.missing);
      if (!list.length) return toast('Hier gibt es nichts zum Abspielen.', 'err');
      const label = resume.closest('.resume-tile')?.querySelector('.resume-title')?.textContent || '';
      // Mixed again if the player is set to mix, from the top otherwise.
      if (player.state.shuffle) player.shuffleTracks(list, label, `/${key}`);
      else player.playTracks(list, 0, label, `/${key}`);
    } catch (err) {
      toast(errorText(err), 'err');
    }
    return;
  }

  // Collection play / shuffle buttons on cards and page heads
  const play = e.target.closest('[data-play-all], [data-play-album], [data-play-singles], [data-play-genre], [data-play-track], [data-play-episode]');
  if (play) {
    e.preventDefault();
    e.stopPropagation();
    try {
      const list = await tracksFor(play);
      if (!list || !list.length) return toast('Hier gibt es nichts zum Abspielen.', 'err');
      if (player.state.shuffle) player.setShuffle(false);
      const tile = play.closest('.card, .list-row');
      player.playTracks(
        list,
        0,
        tile
          ? tile.querySelector('.card-title, .list-title')?.textContent || ''
          : pageName(),
        // A card's link: what was put on is the album or interpret it points at,
        // not the shelf. Without a card the page is the list, so its rows light up.
        tile ? tile.getAttribute('href') || '' : currentSourceKey()
      );
    } catch (err) {
      toast(errorText(err), 'err');
    }
    return;
  }

  // A whole book, from where it was left. The parts are already in view.tracks
  // (the book view hands them over for exactly this) and the resume index says
  // which file to open; the part's own resumeAt puts the playhead inside it.
  const playBook = e.target.closest('[data-play-book]');
  if (playBook) {
    e.preventDefault();
    const at = Number(playBook.dataset.resumeIndex) || 0;
    if (!view.tracks.length) return toast('Hier gibt es nichts zum Abspielen.', 'err');
    // A book is read in its order, never shuffled.
    if (player.state.shuffle) player.setShuffle(false);
    player.playTracks(view.tracks, at, pageName(), currentSourceKey());
    return;
  }

  const bookHeard = e.target.closest('[data-book-heard]');
  if (bookHeard) {
    e.preventDefault();
    const bookId = Number(bookHeard.dataset.bookHeard);
    const heard = bookHeard.dataset.heard !== '1';
    try {
      await api.setBookHeard(bookHeard.dataset.kind || 'audiobooks', bookId, heard);
      // Every part of the book changed at once, so the whole page is redrawn -
      // but the reader has not gone anywhere.
      render({ keep: true });
    } catch (err) {
      toast(errorText(err), 'err');
    }
    return;
  }

  const shuffleAll = e.target.closest('[data-shuffle-all]');
  if (shuffleAll) {
    player.shuffleTracks(view.tracks, pageName(), currentSourceKey());
    return;
  }

  // The two random runs off the home page; the second draws only unrated songs.
  const shuffleLibrary = e.target.closest('[data-shuffle-library], [data-shuffle-unrated]');
  if (shuffleLibrary) {
    startRandomRun('shuffleUnrated' in shuffleLibrary.dataset);
    return;
  }

  // A cover at full size. The tile itself is the button (see detailHead).
  const zoom = e.target.closest('[data-zoom]');
  if (zoom) {
    e.preventDefault();
    lightbox(zoom.dataset.zoom, zoom.dataset.zoomLabel || '');
    return;
  }

  // Star chips replace the history entry - a filter is not a place. Coming from
  // outside the filtered list (an artist page) pushes, so back leads there again.
  const starChip = e.target.closest('[data-stars]');
  if (starChip) {
    const row = starChip.closest('[data-star-base]');
    const base = row ? row.dataset.starBase : '/stars';
    navigate(`${base}/${starChip.dataset.stars}`, {
      replace: window.location.pathname.startsWith(`${base}/`),
    });
    return;
  }

  // Sortable column headers on "Alle Songs". The sort is remembered on the
  // account, so the current one may come from there instead of from the URL -
  // reading it back from the URL alone would break the asc/desc toggle.
  const sortBtn = e.target.closest('[data-sort]');
  // A list that sorts on its own (a dynamic playlist) says its current order
  // and leaves the order "Alle Songs" remembers alone.
  const localSort = sortBtn && sortBtn.closest('[data-sort-local]');
  if (localSort) {
    const key = sortBtn.dataset.sort;
    const [currentKey, currentDir] = localSort.dataset.sortLocal.split(':');
    const dir = currentKey === key && currentDir !== 'desc' ? 'desc' : 'asc';
    navigate(`${window.location.pathname}?sort=${key}&dir=${dir}`, { replace: true });
    return;
  }
  if (sortBtn) {
    const key = sortBtn.dataset.sort;
    const params = new URLSearchParams(window.location.search);
    const saved = shell.prefs.trackSort || {};
    const current = {
      key: params.get('sort') || saved.key || 'title',
      dir: params.get('dir') || saved.dir || 'asc',
    };
    const dir = current.key === key && current.dir !== 'desc' ? 'desc' : 'asc';
    setPref('trackSort', { key, dir });
    navigate(`${window.location.pathname}?sort=${key}&dir=${dir}`, { replace: true });
    return;
  }

  // Row menu
  const menu = e.target.closest('[data-menu-track]');
  if (menu) {
    const rect = menu.getBoundingClientRect();
    openTrackMenu(rect.right - 210, rect.bottom + 4, Number(menu.dataset.menuTrack));
    return;
  }

  const editAlbum = e.target.closest('[data-edit-album]');
  if (editAlbum) {
    editAlbumDialog(Number(editAlbum.dataset.editAlbum));
    return;
  }

  const editArtist = e.target.closest('[data-edit-artist]');
  if (editArtist) {
    editArtistDialog(Number(editArtist.dataset.editArtist));
    return;
  }

  const editAuthor = e.target.closest('[data-edit-author]');
  if (editAuthor) {
    editAuthorDialog(Number(editAuthor.dataset.editAuthor), editAuthor.dataset.kind || 'audiobooks');
    return;
  }

  const ebookRead = e.target.closest('[data-ebook-read]');
  if (ebookRead) {
    e.preventDefault();
    const id = Number(ebookRead.dataset.ebookRead);
    const done = ebookRead.dataset.done !== '1';
    try {
      // The place in the book is kept on purpose: marking one unread should
      // hand it back where it was, not at the beginning.
      const { book } = await api.ebook(id);
      await api.ebookProgress(id, {
        doc: book.progress.doc,
        ratio: book.progress.ratio,
        finished: done,
      });
      render({ keep: true });
    } catch (err) {
      toast(errorText(err), 'err');
    }
    return;
  }

  const editEbook = e.target.closest('[data-edit-ebook]');
  if (editEbook) {
    editEbookDialog(Number(editEbook.dataset.editEbook));
    return;
  }

  const editBook = e.target.closest('[data-edit-book]');
  if (editBook) {
    editBookDialog(Number(editBook.dataset.editBook), editBook.dataset.kind || 'audiobooks');
    return;
  }

  const favorite = e.target.closest('[data-favorite]');
  if (favorite) {
    setFavorite(favorite.dataset.favorite, Number(favorite.dataset.favoriteId), favorite.getAttribute('aria-pressed') !== 'true');
    return;
  }

  const pin = e.target.closest('[data-pin-playlist]');
  if (pin) {
    setPinned(Number(pin.dataset.pinPlaylist), pin.getAttribute('aria-pressed') !== 'true');
    return;
  }

  // Keeping a dynamic list for good: from here on it needs a name of its own,
  // and the one the filters wrote is the suggestion.
  const keep = e.target.closest('[data-keep-playlist]');
  if (keep) {
    const id = Number(keep.dataset.keepPlaylist);
    promptText({
      title: 'Playlist speichern',
      label: 'Name der Playlist',
      value: pageName(),
      confirmLabel: 'Speichern',
      onSubmit: async (value) => {
        const res = await api.keepPlaylist(id, value);
        shell.playlists = res.tree;
        toast('Playlist gespeichert.');
        render({ keep: true });
      },
    });
    return;
  }

  const extend = e.target.closest('[data-extend-playlist]');
  if (extend) {
    try {
      const res = await api.extendPlaylist(Number(extend.dataset.extendPlaylist));
      shell.playlists = res.tree;
      render({ keep: true });
    } catch (err) {
      toast(errorText(err), 'err');
    }
    return;
  }

  // Playlist header actions
  const rename = e.target.closest('[data-rename-playlist]');
  if (rename) {
    const id = Number(rename.dataset.renamePlaylist);
    promptText({
      title: 'Playlist umbenennen',
      label: 'Name',
      value: pageName(),
      confirmLabel: 'Speichern',
      onSubmit: async (value) => {
        await api.updatePlaylist(id, { name: value });
        await refreshShell();
        render();
      },
    });
    return;
  }

  const del = e.target.closest('[data-delete-playlist]');
  if (del) {
    const id = Number(del.dataset.deletePlaylist);
    const ok = await confirmDialog({
      title: 'Playlist löschen',
      message: 'Die Playlist wird gelöscht. Die Songs selbst bleiben in deiner Bibliothek. Das lässt sich nicht rückgängig machen.',
      confirmLabel: 'Playlist löschen',
    });
    if (!ok) return;
    await api.deletePlaylist(id);
    await refreshShell();
    navigate('/');
  }
});

async function setFavorite(kind, id, favorite) {
  try {
    await api.setFavorite(kind, id, favorite);
    render({ keep: true });
  } catch (err) {
    toast(errorText(err), 'err');
  }
}

// Right-click an entry of Interpreten, Alben or Genres to mark it a favourite.
content.addEventListener('contextmenu', (e) => {
  if (!view.favorites) return;
  const entry = e.target.closest('.card[href], .list-row[href]');
  const m = entry && entry.getAttribute('href').match(/^\/(artists|albums|genres)\/(\d+)$/);
  if (!m || m[1] !== view.favorites.kind) return;
  e.preventDefault();
  const id = Number(m[2]);
  const on = view.favorites.ids.has(id);
  contextMenu(e.clientX, e.clientY, [
    {
      label: on ? 'Aus Favoriten entfernen' : 'Zu Favoriten',
      icon: on ? 'heart-outline' : 'heart',
      onSelect: () => setFavorite(m[1], id, !on),
    },
  ]);
});

// Right-click anywhere on a track row opens the same menu.
content.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.track-row.item');
  if (!row) return;
  e.preventDefault();
  openTrackMenu(e.clientX, e.clientY, Number(row.dataset.trackId), row.dataset.itemId);
});

// Holding a row opens its menu. Done here rather than by the browser's own long
// press, whose behaviour depends on whether it thinks there is text to select.
const LONG_PRESS = 480;
const PRESS_SLOP = 12;
let pressTimer = null;
let pressFrom = null;
let pressHandled = false;

function endPress() {
  clearTimeout(pressTimer);
  pressTimer = null;
}

content.addEventListener('touchstart', (e) => {
  endPress();
  if (e.touches.length !== 1) return;
  const row = e.target.closest('.track-row.item');
  if (!row || e.target.closest('a, button')) return;

  const touchPoint = e.touches[0];
  pressFrom = { x: touchPoint.clientX, y: touchPoint.clientY };
  pressHandled = false;
  pressTimer = setTimeout(() => {
    pressTimer = null;
    pressHandled = true;
    // A short buzz is the only confirmation a phone can give that the press was
    // long enough - without it the menu just appears out of nowhere.
    if (navigator.vibrate) navigator.vibrate(12);
    openTrackMenu(pressFrom.x, pressFrom.y, Number(row.dataset.trackId), row.dataset.itemId);
  }, LONG_PRESS);
}, { passive: true });

content.addEventListener('touchmove', (e) => {
  if (!pressTimer) return;
  const touchPoint = e.touches[0];
  if (Math.abs(touchPoint.clientX - pressFrom.x) > PRESS_SLOP
    || Math.abs(touchPoint.clientY - pressFrom.y) > PRESS_SLOP) endPress();
}, { passive: true });

content.addEventListener('touchend', endPress, { passive: true });
content.addEventListener('touchcancel', endPress, { passive: true });

function openTrackMenu(x, y, trackId, itemId) {
  const track = view.tracks.find((t) => t.id === trackId);
  if (!track) return;
  const index = view.tracks.indexOf(track);

  // A part of a book is never a row on a page, but the queue panel reaches it,
  // and there the only sensible answer is the book it belongs to.
  if (track.audiobookId) {
    contextMenu(x, y, [
      { label: 'Jetzt abspielen', icon: 'play', onSelect: () => player.playTracks(view.tracks, index, pageName(), currentSourceKey()) },
      {
        label: track.bookKind === 'drama' ? 'Zum Hörspiel' : 'Zum Hörbuch',
        icon: 'book',
        onSelect: () => navigate(`/${spokenBase(track)}/books/${track.audiobookId}`),
      },
    ]);
    return;
  }

  // An episode has no rating, playlist or interpret - only a "heard" flag.
  if (track.podcastId) {
    const items = track.missing
      ? []
      : [
          { label: 'Jetzt abspielen', icon: 'play', onSelect: () => player.playTracks(view.tracks, index, pageName(), currentSourceKey()) },
          { label: 'Als Nächstes spielen', icon: 'queue', onSelect: () => { player.playNext([track]); toast('Kommt als Nächstes.'); } },
          { label: 'Zur Warteschlange', icon: 'plus', onSelect: () => { player.enqueue([track]); toast('Zur Warteschlange hinzugefügt.'); } },
          null,
        ];
    items.push(
      track.completed
        ? { label: 'Als ungehört markieren', icon: 'refresh', onSelect: () => markEpisode(track, false) }
        : { label: 'Als gehört markieren', icon: 'check-circle', onSelect: () => markEpisode(track, true) }
    );
    items.push({ label: 'Zur Sendung', icon: 'mic', onSelect: () => navigate(`/podcasts/${track.podcastId}`) });
    contextMenu(x, y, items);
    return;
  }

  // A track whose file is gone keeps its rating and its place in playlists, so
  // it keeps its menu - only the playback entries would go nowhere.
  const items = track.missing
    ? [{ label: 'Zu Playlist hinzufügen …', icon: 'list', onSelect: () => addToPlaylistDialog([trackId]) }]
    : [
        { label: 'Jetzt abspielen', icon: 'play', onSelect: () => player.playTracks(view.tracks, index, pageName(), currentSourceKey()) },
        { label: 'Als Nächstes spielen', icon: 'queue', onSelect: () => { player.playNext([track]); toast('Kommt als Nächstes.'); } },
        { label: 'Zur Warteschlange', icon: 'plus', onSelect: () => { player.enqueue([track]); toast('Zur Warteschlange hinzugefügt.'); } },
        null,
        { label: 'Zu Playlist hinzufügen …', icon: 'list', onSelect: () => addToPlaylistDialog([trackId]) },
      ];

  // The rating column is dropped from the track list on a narrow screen, so
  // this entry is the phone's way to it - a missing file keeps its rating and
  // therefore keeps the entry too.
  items.push({ label: 'Bewerten …', icon: 'star', onSelect: () => rateDialog(track) });

  if (track.albumId) {
    items.push({ label: 'Zum Album', icon: 'disc', onSelect: () => navigate(`/albums/${track.albumId}`) });
  } else {
    // A single has no album page to take its cover, its date and its genres
    // from - it carries all three itself, so it gets its own editor.
    items.push({ label: 'Single bearbeiten …', icon: 'edit', onSelect: () => editSingleDialog(track) });
  }
  if (track.artistId) {
    items.push({ label: 'Zum Interpreten', icon: 'user', onSelect: () => navigate(`/artists/${track.artistId}`) });
  }

  if (itemId && view.playlistId) {
    items.push(null, {
      label: 'Aus Playlist entfernen',
      icon: 'trash',
      danger: true,
      onSelect: async () => {
        await api.removeFromPlaylist(view.playlistId, itemId);
        await refreshShell();
        render({ keep: true });
      },
    });
  }

  contextMenu(x, y, items);
}

// Heard, or not heard after all. Marking one unplayed clears its position too,
// because that is what the request means: start it over.
async function markEpisode(track, completed) {
  try {
    const res = await api.saveProgress(track.id, { position: 0, completed });
    player.applyEpisodeProgress(track.id, res.position, res.completed);
    // The list the user is looking at changes under them - the same case the
    // star playlists have, and the same answer: redraw without moving.
    render({ keep: true });
  } catch (err) {
    toast(errorText(err), 'err');
  }
}

// Pages drawn from the ratings, redrawn in place when one changes: the star playlists (also
// narrowed to one artist) and the home page with its "Bewertet" bar.
const RATING_PAGES = /^\/(?:(?:stars|artists\/\d+\/stars)\/|$)/;

// A rating is queued before it is sent, so a dropped connection cannot lose it:
// the queue outlives the page, the stars show pale until the server has it, and
// flushRatings sends what is left on the next connection.
async function rate(trackId, value) {
  const track = view.tracks.find((t) => t.id === trackId) || player.currentTrack();
  const onScreen = track && track.id === trackId ? track.stars : 0;
  // Clicking the star a track already has clears it. "Already has" is the queue's
  // value where there is one, or a second click would compare against the server's.
  const current = pendingRatings.currentStars(trackId, onScreen);
  const next = current === value ? 0 : value;
  // Taking a rating away keeps its stars on screen, pale, until the server
  // agrees: a row that empties at once has nothing left to show as waiting.
  pendingRatings.put(trackId, next, next || current);
  paintRating(trackId, next);
  try {
    const res = await api.rate(trackId, next);
    pendingRatings.clear(trackId, next);
    shell.starCounts = res.counts;
    paintRating(trackId, res.stars);
    renderSidebar();
    if (RATING_PAGES.test(window.location.pathname)) render({ keep: true });
  } catch (err) {
    if (err && PERMANENT_RATING_ERRORS.has(err.code)) {
      pendingRatings.clear(trackId);
      paintRating(trackId, current);
      return toast(errorText(err), 'err');
    }
    // Deliberately not an error: nothing was lost, it is written down. Saying
    // "schiefgelaufen" about a rating that is safely queued is exactly what
    // makes someone give it a second time.
    toast('Bewertung gemerkt, wird übertragen sobald der Server da ist.');
  }
}

// Every widget showing this track's rating, plus the copies the queue holds.
// `stars()` reads the queue itself, so the value handed in here only decides
// what is drawn once the entry is gone.
function paintRating(trackId, value) {
  for (const t of view.tracks) if (t.id === trackId) t.stars = value;
  // The player bar redraws itself through applyRating -> renderPlayer, so only
  // the widgets inside the current view are replaced here.
  player.applyRating(trackId, value);
  content.querySelectorAll(`[data-stars-for="${trackId}"]`).forEach((node) => {
    node.outerHTML = stars(value, trackId, node.classList.contains('readonly'));
  });
}

// Errors that will read the same tomorrow. Anything else (a proxy, a restart, no
// network) keeps the rating queued: dropping one over a hiccup is the bug the queue exists for.
const PERMANENT_RATING_ERRORS = new Set(['not_found', 'invalid_stars']);

// What the queue still holds. Runs when the page comes up and whenever the
// browser says there is a network again, so a rating given in a dead spot goes
// up by itself instead of having to be given a second time.
async function flushRatings() {
  let sent = 0;
  for (const [trackId, value] of pendingRatings.entries()) {
    try {
      const res = await api.rate(trackId, value);
      pendingRatings.clear(trackId, value);
      shell.starCounts = res.counts;
      paintRating(trackId, res.stars);
      sent += 1;
    } catch (err) {
      if (err && PERMANENT_RATING_ERRORS.has(err.code)) {
        pendingRatings.clear(trackId);
        continue;
      }
      // No server. The rest of the queue is not worth trying now.
      break;
    }
  }
  if (sent) {
    renderSidebar();
    if (RATING_PAGES.test(window.location.pathname)) render({ keep: true });
  }
}

window.addEventListener('online', flushRatings);

// --- Scrollbars that keep out of the way ------------------------------------

// The half of the Chromium scrollbar in styles.css that CSS cannot do. 1000 ms of
// rest and a 400 ms fade copy Firefox on GTK, which draws its own bar and skips this.
if (!touch.matches && CSS.supports('selector(::-webkit-scrollbar)')) {
  const REST_MS = 1000;
  const FADE_STEP_MS = 100;
  const FADE_STEPS = 3;
  const root = document.documentElement;
  let restTimer = null;
  let hovered = null;

  const fade = (step) => {
    if (hovered) return;
    if (step > FADE_STEPS) {
      root.classList.remove('scrollbars-shown');
      delete root.dataset.scrollbarFade;
      return;
    }
    root.dataset.scrollbarFade = String(step);
    restTimer = setTimeout(() => fade(step + 1), FADE_STEP_MS);
  };

  const wake = () => {
    root.classList.add('scrollbars-shown');
    delete root.dataset.scrollbarFade;
    clearTimeout(restTimer);
    restTimer = setTimeout(() => fade(1), REST_MS);
  };

  document.addEventListener('pointermove', (e) => {
    // Held down means the thumb is being dragged, and the bar stays wide even
    // when the pointer drifts off it.
    if (!e.buttons) {
      // Over its own scrollbar an element is the target itself, with the
      // pointer past the edge of its client box.
      const el = e.target;
      const onBar =
        el instanceof Element &&
        ((el.scrollHeight > el.clientHeight && e.offsetX >= el.clientWidth) ||
          (el.scrollWidth > el.clientWidth && e.offsetY >= el.clientHeight))
          ? el
          : null;
      if (onBar !== hovered) {
        hovered?.classList.remove('scrollbar-hover');
        onBar?.classList.add('scrollbar-hover');
        hovered = onBar;
      }
    }
    wake();
  }, { passive: true });
  document.addEventListener('scroll', wake, { capture: true, passive: true });
  // The bar sits on the window's edge, so the pointer often leaves right off it,
  // and no pointermove ever comes to say it is gone.
  document.addEventListener('mouseout', (e) => {
    if (e.relatedTarget || !hovered) return;
    hovered.classList.remove('scrollbar-hover');
    hovered = null;
    wake();
  });
}

// --- Names that had to be cut off -------------------------------------------

// A cut-off title gets its full text as a tooltip, and only a cut-off one. Measured
// on hover, not while rendering: rows are `content-visibility: auto`, so most have
// no layout yet, and the answer changes with every resize.
document.addEventListener('pointerover', (e) => {
  const clip = e.target.closest && e.target.closest('[data-clip]');
  // A missing file explains itself on the row already, and a title on the span
  // inside it would win over that far more useful message.
  if (!clip || clip.closest('[data-missing]')) return;
  // A pixel of slack: sub-pixel text metrics make scrollWidth exceed
  // clientWidth by a fraction on strings that fit exactly.
  if (clip.scrollWidth > clip.clientWidth + 1) clip.setAttribute('title', clip.textContent.trim());
  else clip.removeAttribute('title');
});

// --- Drag and drop inside a playlist ---------------------------------------

let dragIndex = null;

content.addEventListener('dragstart', (e) => {
  const row = e.target.closest('.track-row.item[draggable="true"]');
  if (!row) return;
  dragIndex = Number(row.dataset.index);
  row.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragIndex));
});

content.addEventListener('dragover', (e) => {
  const row = e.target.closest('.track-row.item[draggable="true"]');
  if (!row || dragIndex === null) return;
  e.preventDefault();
  const rect = row.getBoundingClientRect();
  const below = e.clientY > rect.top + rect.height / 2;
  content.querySelectorAll('.drop-above, .drop-below').forEach((r) => r.classList.remove('drop-above', 'drop-below'));
  row.classList.add(below ? 'drop-below' : 'drop-above');
});

content.addEventListener('dragend', () => {
  content.querySelectorAll('.dragging, .drop-above, .drop-below')
    .forEach((r) => r.classList.remove('dragging', 'drop-above', 'drop-below'));
  // A dragged row scrolled out of the list waits hidden behind it (vlist.js).
  content.querySelectorAll('.track-row.item[hidden]').forEach((r) => r.remove());
  dragIndex = null;
});

// A row the list draws while scrolling knows nothing of the page around it.
function decorateRows() {
  markPlayingRow();
  if (dragIndex !== null) {
    content.querySelector(`.track-row.item[data-index="${dragIndex}"]:not([hidden])`)?.classList.add('dragging');
  }
}

vlist.setup(content, decorateRows);

content.addEventListener('drop', async (e) => {
  const row = e.target.closest('.track-row.item[draggable="true"]');
  if (!row || dragIndex === null || !view.playlistId) return;
  e.preventDefault();

  const rect = row.getBoundingClientRect();
  const below = e.clientY > rect.top + rect.height / 2;
  let target = Number(row.dataset.index) + (below ? 1 : 0);
  if (dragIndex < target) target -= 1;

  const list = [...view.tracks];
  const [moved] = list.splice(dragIndex, 1);
  list.splice(target, 0, moved);
  dragIndex = null;

  try {
    await api.reorderPlaylist(view.playlistId, list.map((t) => t.itemId));
    render({ keep: true });
  } catch (err) {
    toast(errorText(err), 'err');
  }
});

// ============================================================================
// Player UI
// ============================================================================

const el = {
  playBtn: document.getElementById('btn-play'),
  prevBtn: document.getElementById('btn-prev'),
  nextBtn: document.getElementById('btn-next'),
  shuffleBtn: document.getElementById('btn-shuffle'),
  repeatBtn: document.getElementById('btn-repeat'),
  back15Btn: document.getElementById('btn-back15'),
  fwd15Btn: document.getElementById('btn-fwd15'),
  speedBtn: document.getElementById('btn-speed'),
  heardBtn: document.getElementById('btn-heard'),
  muteBtn: document.getElementById('btn-mute'),
  queueBtn: document.getElementById('btn-queue'),
  visualBtn: document.getElementById('btn-visualizer'),
  volume: document.getElementById('volume'),
  seek: document.getElementById('seek'),
  seekFill: document.getElementById('seek-fill'),
  seekBuffer: document.getElementById('seek-buffer'),
  seekKnob: document.getElementById('seek-knob'),
  elapsed: document.getElementById('time-elapsed'),
  total: document.getElementById('time-total'),
  nowArt: document.getElementById('now-art'),
  nowTitle: document.getElementById('now-title'),
  nowArtist: document.getElementById('now-artist'),
  nowStars: document.getElementById('now-stars'),
  nowAdd: document.getElementById('now-add'),
  queue: document.getElementById('queue'),
  queueList: document.getElementById('queue-list'),
  queueSource: document.getElementById('queue-source'),
  lyricsBtn: document.getElementById('btn-lyrics'),
  lyrics: document.getElementById('lyrics'),
  lyricsBody: document.getElementById('lyrics-body'),
  bigview: document.getElementById('bigview'),
  bigLyrics: document.getElementById('bigview-lyrics'),
  bigviewArt: document.getElementById('bigview-art'),
  bigviewTitle: document.getElementById('bigview-title'),
  bigviewSub: document.getElementById('bigview-sub'),
  bigviewLine: document.getElementById('bigview-line'),
  bigviewCanvas: document.getElementById('bigview-canvas'),
  lyricsTitle: document.getElementById('lyrics-title'),
  nowLine: document.getElementById('now-line'),
  meter: document.getElementById('meter'),
  playerBar: document.querySelector('.player'),
  now: document.querySelector('.now'),
  nowSource: document.getElementById('now-source'),
  collapseBtn: document.getElementById('now-collapse'),
  seekChapters: document.getElementById('seek-chapters'),
  chaptersBtn: document.getElementById('btn-chapters'),
  chapters: document.getElementById('chapters'),
  chaptersList: document.getElementById('chapters-list'),
  chaptersTitle: document.getElementById('chapters-title'),
};

el.playBtn.addEventListener('click', () => player.toggle());
el.prevBtn.addEventListener('click', () => player.previous());
el.nextBtn.addEventListener('click', () => player.next(true));
el.back15Btn.addEventListener('click', () => player.skipBy(-player.SKIP_SECONDS));
el.fwd15Btn.addEventListener('click', () => player.skipBy(player.SKIP_SECONDS));

const speedLabel = (value) => `${String(value).replace('.', ',')}×`;
el.speedBtn.addEventListener('click', () => {
  const box = el.speedBtn.getBoundingClientRect();
  const now = player.speed();
  contextMenu(box.left, box.top - 8, player.SPEEDS.map((value) => ({
    label: speedLabel(value),
    icon: value === now ? 'check' : 'blank',
    onSelect: () => {
      player.setSpeed(value);
      el.speedBtn.textContent = speedLabel(value);
    },
  })), { above: true });
});

// Pages that show what has been heard, redrawn after the mark changed.
const redrawSpoken = () => {
  if (/^\/(podcasts|audiobooks|audiodramas)(\/|$)/.test(window.location.pathname)) render({ keep: true });
};
el.heardBtn.addEventListener('click', async () => {
  const track = player.currentTrack();
  el.heardBtn.disabled = true;
  try {
    const undo = await player.markHeard();
    if (!undo) return;
    redrawSpoken();
    toast(`„${track.title}“ als gehört markiert`, '', {
      label: 'Rückgängig',
      onSelect: () => undo().then(redrawSpoken).catch((err) => toast(errorText(err), 'err')),
    });
  } catch (err) {
    toast(errorText(err), 'err');
  } finally {
    el.heardBtn.disabled = false;
  }
});
el.shuffleBtn.addEventListener('click', () => player.setShuffle(!player.state.shuffle));
el.repeatBtn.addEventListener('click', () => player.cycleRepeat());
el.muteBtn.addEventListener('click', () => player.toggleMute());
el.volume.addEventListener('input', () => player.setVolume(Number(el.volume.value) / 100));

// The slider is left alone while dragged, not while focused: a click focuses it,
// and wheel steps would then change the sound without moving the thumb.
let volumeDragging = false;
el.volume.addEventListener('pointerdown', () => { volumeDragging = true; });
el.volume.addEventListener('pointerup', () => { volumeDragging = false; });
el.volume.addEventListener('pointercancel', () => { volumeDragging = false; });

// The plus next to the stars: the one thing worth doing with a song while it is
// playing. Playlists only - a rating is what the stars right next to it are
// for, and offering both would say the same thing twice.
el.nowAdd.addEventListener('click', () => {
  const track = player.currentTrack();
  if (track) addToPlaylistDialog([track.id], { create: false });
});

// The wheel over the volume control changes it, the way a streaming client
// does: up is louder. Not passive - the page must not scroll underneath it.
const VOLUME_STEP = 0.05;
document.querySelector('.volume').addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    // From what the control shows, not from the stored level: muted the slider
    // stands at zero, so a step up has to come back from zero as well.
    player.setVolume(player.shownVolume() + (e.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP));
  },
  { passive: false }
);

// The queue slides in over everything, so on a phone it is one of the things
// the back button has to take away again.
function openQueue() {
  if (el.queue.classList.contains('open')) return;
  // The lyrics panel sits in the same place; two of them would stack.
  closeLyrics();
  closeChapters();
  el.queue.classList.add('open');
  pushOverlay('queue', closeQueue);
}

function closeQueue() {
  if (!el.queue.classList.contains('open')) return;
  el.queue.classList.remove('open');
  forgetOverlay('queue');
  // Rows scrolled into view are dropped again once the panel is out of sight,
  // or every play/pause would keep redrawing them (see renderQueue).
  if (queueShown > QUEUE_PAGE) {
    setTimeout(() => {
      if (el.queue.classList.contains('open')) return;
      queueShown = QUEUE_PAGE;
      drawnQueue = null;
      renderQueue(player.state);
      el.queueList.scrollTop = 0;
    }, 300);
  }
}

function toggleQueue() {
  if (el.queue.classList.contains('open')) closeQueue();
  else openQueue();
}

el.queueBtn.addEventListener('click', toggleQueue);
document.getElementById('queue-close').addEventListener('click', closeQueue);

// --- Chapter panel ----------------------------------------------------------
// The third panel in the same place, and the only one a book has: its queue is
// a list of files nobody is meant to see and it has no words to follow, so
// while a book plays this one takes both their places.

function openChapters() {
  if (el.chapters.classList.contains('open')) return;
  closeQueue();
  closeLyrics();
  el.chapters.classList.add('open');
  el.chaptersBtn.setAttribute('aria-pressed', 'true');
  pushOverlay('chapters', closeChapters);
  scrollToRunningChapter();
}

function closeChapters() {
  if (!el.chapters.classList.contains('open')) return;
  el.chapters.classList.remove('open');
  el.chaptersBtn.setAttribute('aria-pressed', 'false');
  forgetOverlay('chapters');
}

function toggleChapters() {
  if (el.chapters.classList.contains('open')) closeChapters();
  else openChapters();
}

el.chaptersBtn.addEventListener('click', toggleChapters);
document.getElementById('chapters-close').addEventListener('click', closeChapters);

// Jumping to a chapter is a seek inside the file it lies in - and, for a book
// of several parts, a jump to the right file first. `jumpTo` takes the offset
// rather than seeking afterwards, which would race the load.
el.chaptersList.addEventListener('click', (e) => {
  const row = e.target.closest('[data-chapter]');
  if (!row) return;
  const chapter = bookChapters.list[Number(row.dataset.chapter)];
  if (!chapter) return;

  const part = bookChapters.parts[chapter.part];
  const track = player.currentTrack();
  if (part && track && part.id !== track.id) {
    const at = player.state.order.findIndex(
      (i) => player.state.queue[i] && player.state.queue[i].id === part.id
    );
    if (at >= 0) {
      player.jumpTo(at, chapter.offset);
      return;
    }
  }
  player.seekToTime(chapter.offset);
});

// --- The chapters of the book that is playing -------------------------------
// Loaded once per book, the way the lyrics are loaded once per song: the
// transport asks for them by nothing more than "a different book is running".

const bookChapters = { bookId: null, list: [], parts: [] };
let chapterSeq = 0;

// Which of the two libraries a track belongs to. The server sends `bookKind`
// with every book part, so nothing here has to remember which page it came
// from - a play reached from the search links back into the plays.
function spokenBase(track) {
  return track && track.bookKind === 'drama' ? 'audiodramas' : 'audiobooks';
}

function loadChapters(track) {
  const id = track && track.audiobookId ? track.audiobookId : null;
  if (bookChapters.bookId === id) return;

  bookChapters.bookId = id;
  bookChapters.list = [];
  bookChapters.parts = [];
  player.clearChapters();
  renderChapters();
  paintChapterMarks();
  if (!id) return;

  const seq = (chapterSeq += 1);
  api
    .spokenBook(spokenBase(track), id)
    .then(({ book }) => {
      if (seq !== chapterSeq) return;
      bookChapters.list = book.chapters || [];
      bookChapters.parts = book.parts || [];
      player.setChapters(id, bookChapters.list, bookChapters.parts);
      renderChapters();
      paintChapterMarks();
    })
    .catch(() => {
      // Without chapters a book is one long bar under its own title - no error.
      if (seq !== chapterSeq) return;
      renderChapters();
    });
}

function renderChapters() {
  const track = player.currentTrack();
  el.chaptersTitle.textContent = track && track.book ? track.book : 'Nichts ausgewählt';

  if (!bookChapters.list.length) {
    el.chaptersList.innerHTML =
      `<div class="empty small"><p>${
        player.currentTrack() && player.currentTrack().bookKind === 'drama' ? 'Dieses Hörspiel' : 'Dieses Hörbuch'
      } hat keine Kapitelmarken.</p></div>`;
    return;
  }

  const here = player.currentChapter();
  el.chaptersList.innerHTML = bookChapters.list
    .map((chapter, i) => {
      const running = here && here.index === chapter.index;
      // .queue-item on purpose: the same grid, the same hover, the same amber
      // for the row that is running. A chapter list is the queue panel's
      // list, only of a different thing.
      return `<button type="button" class="queue-item chapter-row${running ? ' playing' : ''}" data-chapter="${i}">
          <span class="queue-pos">${i + 1}</span>
          <span class="queue-title">${esc(chapter.title || `Kapitel ${i + 1}`)}</span>
          <span class="queue-pos">${fmt.duration(chapter.start)}</span>
        </button>`;
    })
    .join('');
}

// Only the marker moves while a book plays, so the list is not rebuilt for it.
function markRunningChapter() {
  const here = player.currentChapter();
  const at = here ? here.index : -1;
  if (at === paintedChapter) return;
  paintedChapter = at;
  el.chaptersList.querySelectorAll('.chapter-row').forEach((row) => {
    row.classList.toggle('playing', Number(row.dataset.chapter) === at);
  });
  if (el.chapters.classList.contains('open')) scrollToRunningChapter();
}

let paintedChapter = -1;

function scrollToRunningChapter() {
  const row = el.chaptersList.querySelector('.chapter-row.playing');
  if (row) row.scrollIntoView({ block: 'center' });
}

// Where the chapters begin, drawn on the rail. Placed from JS on purpose: the
// app sends `style-src 'self'`, so a style attribute in the markup is dropped silently.
function paintChapterMarks() {
  const track = player.currentTrack();
  const marks = track ? player.chaptersHere() : [];
  const total = player.state.duration || 0;
  if (!marks.length || !total) {
    el.seekChapters.innerHTML = '';
    return;
  }
  el.seekChapters.innerHTML = marks.map(() => '<span class="seek-chapter"></span>').join('');
  const nodes = el.seekChapters.children;
  marks.forEach((chapter, i) => {
    // The mark at second zero is the start of the bar and would only thicken
    // its left edge.
    if (chapter.start <= 0) {
      nodes[i].hidden = true;
      return;
    }
    nodes[i].style.left = `${Math.min(100, (chapter.start / total) * 100)}%`;
  });
}
el.visualBtn.addEventListener('click', () => toggleBigView());

// --- The player as a screen of its own (phones) -----------------------------
// Tapping the strip opens the same element full screen (.player.expanded), so every
// control keeps its wiring. It moves as a sheet: `.sheet-out` is the closed position,
// and a drag writes the offset through the CSSOM (the CSP forbids style attributes).
const SHEET_MS = 320;

function expanded() {
  return el.playerBar.classList.contains('expanded');
}

// Forces the layout so the next class change starts a transition from here
// instead of being collapsed into one style recalculation with it.
function reflow(node) {
  void node.offsetHeight;
}

let sheetTimer = null;

// Per tab, so a phone browser that drops the tab in the background and reloads it
// brings the full screen back with the page.
const PLAYER_OPEN = 'sonorus-player-open';

function rememberOpen(open) {
  try {
    if (open) sessionStorage.setItem(PLAYER_OPEN, '1');
    else sessionStorage.removeItem(PLAYER_OPEN);
  } catch {
    // storage blocked: the sheet simply starts closed after a reload
  }
}

function wasOpen() {
  try {
    return sessionStorage.getItem(PLAYER_OPEN) === '1';
  } catch {
    return false;
  }
}

function openPlayer({ instant = false } = {}) {
  if (expanded() || !compact.matches || !player.currentTrack()) return;
  clearTimeout(sheetTimer);
  rememberOpen(true);
  if (instant) {
    el.playerBar.classList.add('expanded');
    pushOverlay('player', collapsePlayer);
    return;
  }
  el.playerBar.style.transform = '';
  // `sheet-moving` switches the transition off for the first step, so the sheet is
  // *placed* below the screen; reversing a just-started transition animates nothing.
  el.playerBar.classList.add('expanded', 'sheet-out', 'sheet-moving');
  reflow(el.playerBar);
  el.playerBar.classList.remove('sheet-out', 'sheet-moving');
  pushOverlay('player', collapsePlayer);
}

function collapsePlayer() {
  if (!expanded()) return;
  rememberOpen(false);
  forgetOverlay('player');
  // Whatever the finger left behind is where the slide out starts from, so the
  // transition has to be switched back on before the target is set.
  el.playerBar.classList.remove('sheet-moving');
  reflow(el.playerBar);
  el.playerBar.style.transform = '';
  el.playerBar.classList.add('sheet-out');
  clearTimeout(sheetTimer);
  sheetTimer = setTimeout(() => {
    el.playerBar.classList.remove('expanded', 'sheet-out');
  }, SHEET_MS);
}

el.now.addEventListener('click', (e) => {
  // A link still leads somewhere, and inside the full screen the artwork is
  // just artwork - the chevron is the way out.
  if (e.target.closest('a[data-link]') || expanded() || Date.now() - wipedAt < 500) return;
  openPlayer();
});

// Sideways over the title in the bar steps to the next or the previous song, as in
// the app: left is forward, a third of the width arms it, and a wipe that stops
// short slides back. Moved through the CSSOM like the sheet, for the same CSP.
const nowText = document.querySelector('.now-text');
const WIPE_OUT_MS = 140;
const WIPE_IN_MS = 240;
let wipe = null;
let wipedAt = 0;

function placeTitle(dx, ms = 0) {
  const fade = 1 - 0.7 * Math.min(1, Math.abs(dx) / (nowText.offsetWidth || 1));
  for (const node of [el.nowTitle, el.nowArtist]) {
    node.style.transition = ms ? `transform ${ms}ms ease-out, opacity ${ms}ms ease-out` : 'none';
    node.style.transform = dx ? `translateX(${dx}px)` : '';
    node.style.opacity = dx ? String(fade) : '';
  }
}

nowText.addEventListener('touchstart', (e) => {
  wipe = compact.matches && !expanded() && e.touches.length === 1 && player.currentTrack()
    ? { x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, sideways: null }
    : null;
}, { passive: true });

nowText.addEventListener('touchmove', (e) => {
  if (!wipe) return;
  const t = e.touches[0];
  wipe.dx = t.clientX - wipe.x;
  const dy = t.clientY - wipe.y;
  if (wipe.sideways === null && Math.max(Math.abs(wipe.dx), Math.abs(dy)) > 10) {
    wipe.sideways = Math.abs(wipe.dx) > Math.abs(dy);
  }
  if (!wipe.sideways) return;
  e.preventDefault();
  placeTitle(wipe.dx);
}, { passive: false });

function endWipe(e) {
  if (!wipe) return;
  const { dx, sideways } = wipe;
  wipe = null;
  if (!sideways) return;
  wipedAt = Date.now();
  const width = nowText.offsetWidth;
  const step = e.type === 'touchend' ? (dx <= -width / 3 ? 1 : dx >= width / 3 ? -1 : 0) : 0;
  if (!step) return placeTitle(0, WIPE_IN_MS);
  // Out the way it was wiped, then the new title comes in from the other side.
  placeTitle(-step * width, WIPE_OUT_MS);
  setTimeout(() => {
    if (step > 0) player.next(true);
    else player.previous({ restartFirst: false });
    placeTitle(step * width);
    reflow(el.nowTitle);
    placeTitle(0, WIPE_IN_MS);
  }, WIPE_OUT_MS);
}

nowText.addEventListener('touchend', endWipe, { passive: true });
nowText.addEventListener('touchcancel', endWipe, { passive: true });

el.collapseBtn.addEventListener('click', collapsePlayer);

// Wiping the sheet away is what a phone reaches for before it looks for a
// button, so it follows the finger and only lets go past a distance no tap can
// reach. Not passive: the page must not scroll under the drag.
const SWIPE_CLOSE = 90;
let swipeFrom = null;
let swipeTo = 0;

el.now.addEventListener('touchstart', (e) => {
  swipeFrom = expanded() && e.touches.length === 1 ? e.touches[0].clientY : null;
  swipeTo = 0;
}, { passive: true });

el.now.addEventListener('touchmove', (e) => {
  if (swipeFrom === null) return;
  swipeTo = Math.max(0, e.touches[0].clientY - swipeFrom);
  if (!swipeTo) return;
  e.preventDefault();
  el.playerBar.classList.add('sheet-moving');
  el.playerBar.style.transform = `translateY(${swipeTo}px)`;
}, { passive: false });

el.now.addEventListener('touchend', () => {
  if (swipeFrom === null) return;
  swipeFrom = null;
  if (swipeTo > SWIPE_CLOSE) return collapsePlayer();
  // Not far enough: let it fall back into place instead of leaving it hanging.
  el.playerBar.classList.remove('sheet-moving');
  reflow(el.playerBar);
  el.playerBar.style.transform = '';
}, { passive: true });

// A wide viewport has no fullscreen layout to fall back on, so drop the state
// with it (turning the phone sideways is enough to get here).
compact.addEventListener('change', (e) => {
  if (!e.matches) {
    collapsePlayer();
    el.playerBar.classList.remove('expanded', 'sheet-out', 'sheet-moving');
  }
});

el.nowArt.addEventListener('click', () => {
  // On a phone the artwork opens the full screen instead - see above.
  if (compact.matches) return;
  const track = player.currentTrack();
  if (track && track.albumId) navigate(`/albums/${track.albumId}`);
});

el.nowStars.addEventListener('click', (e) => {
  const star = e.target.closest('[data-rate]');
  if (star) rate(Number(star.dataset.trackId), Number(star.dataset.rate));
});

// --- Seeking ----------------------------------------------------------------
// Pointer capture keeps the drag alive for mouse and finger; the 12 px rail sets
// `touch-action: none` or a finger's drag is taken for a scroll. While held, the
// position is only drawn: seeking on every move re-requests the file and stutters.
let scrub = null;

// On a phone the bar's rail only shows: a thumb reaching for the bar landed on it
// and moved the song. Seeking is the full screen's, and a tap on the rail opens it.
function railReadOnly() {
  return compact.matches && !expanded();
}

el.seek.addEventListener('click', () => {
  if (railReadOnly()) openPlayer();
});

function seekFraction(e) {
  const rect = el.seek.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
}

// The transport as it looks at `fraction`, without touching the audio element.
function paintSeek(fraction) {
  const percent = fraction * 100;
  el.seekFill.style.width = `${percent}%`;
  el.seekKnob.style.left = `${percent}%`;
  el.elapsed.textContent = fmt.duration(fraction * (player.state.duration || 0));
}

el.seek.addEventListener('pointerdown', (e) => {
  if (!player.currentTrack() || railReadOnly()) return;
  // Keeps the focus ring off a rail that was grabbed rather than tabbed to, and
  // stops the browser from turning the press into a text selection.
  e.preventDefault();
  el.seek.setPointerCapture(e.pointerId);
  scrub = seekFraction(e);
  el.seek.classList.add('dragging');
  paintSeek(scrub);
});

el.seek.addEventListener('pointermove', (e) => {
  if (scrub === null) return;
  scrub = seekFraction(e);
  paintSeek(scrub);
});

el.seek.addEventListener('pointerup', () => {
  if (scrub === null) return;
  const at = scrub;
  scrub = null;
  el.seek.classList.remove('dragging');
  player.seekTo(at);
});

el.seek.addEventListener('pointercancel', () => {
  scrub = null;
  el.seek.classList.remove('dragging');
  renderPlayer(player.state);
});

// Keyboard access for the rail: it is a slider, so arrows should move it.
el.seek.addEventListener('keydown', (e) => {
  if (railReadOnly()) return;
  const step = e.shiftKey ? 30 : 5;
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    player.seekTo((player.state.currentTime + step) / (player.state.duration || 1));
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    player.seekTo((player.state.currentTime - step) / (player.state.duration || 1));
  }
});

// --- Rendering the transport ------------------------------------------------

const REPEAT_LABEL = { off: 'Wiederholen: aus', all: 'Wiederholen: alle', one: 'Wiederholen: aktueller Titel' };

// The player emits several times a second. Only the counter and the rail may be
// touched that often; rebuilding the rest would destroy hover, focus and drag state.
let lastPlayerKey = '';

function renderPlayer(s) {
  const track = player.currentTrack();
  if (s.playing) startFrames();

  // Always cheap: the transport position. While the rail is being dragged the
  // fill belongs to the finger, not to the playhead.
  const total = s.duration || 0;
  const percent = total ? Math.min(100, (s.currentTime / total) * 100) : 0;
  if (scrub === null) {
    el.seekFill.style.width = `${percent}%`;
    el.seekKnob.style.left = `${percent}%`;
    el.elapsed.textContent = fmt.duration(s.currentTime);
  }
  el.seekBuffer.style.width = total ? `${Math.min(100, (s.buffered / total) * 100)}%` : '0%';
  el.total.textContent = fmt.duration(total);
  el.seek.setAttribute('aria-valuenow', String(Math.round(percent)));
  el.seek.setAttribute('aria-valuetext', `${fmt.duration(s.currentTime)} von ${fmt.duration(total)}`);

  // Also cheap, and it has to run at this rate: which line is being sung is a
  // question about the playhead. It returns immediately unless the line changed.
  paintLyricPosition(scrub === null ? s.currentTime : scrub * total);

  // The same for a book: which chapter the playhead is in. Both return at once
  // unless it actually changed, which is what lets them sit in the hot path.
  markRunningChapter();
  if (track && track.audiobookId) paintChapterMarks();

  const key = [
    track ? track.id : 0,
    track ? track.stars : 0,
    // A confirmed rating changes no number above, only whether the stars are pale.
    track ? !!pendingRatings.draft(track.id) : false,
    s.playing,
    s.shuffle,
    s.repeat,
    s.muted,
    Math.round(s.volume * 100),
    s.pos,
    // The whole order, not just its length: a reorder changes neither the length
    // nor `pos`, and the queue panel has to redraw for it.
    s.order.join(','),
    s.source,
    // A book stays on one file for fifty hours, so nothing above ever changes
    // while the chapter under the playhead does - and the chapter is what the
    // three lines of the bar are naming.
    (player.currentChapter() || {}).index ?? -1,
  ].join('|');
  if (key === lastPlayerKey) return;
  lastPlayerKey = key;

  el.playBtn.innerHTML = icon(s.playing ? 'pause' : 'play', 19);
  el.playBtn.setAttribute('aria-label', s.playing ? 'Pause' : 'Wiedergabe');
  el.playBtn.disabled = !track;

  el.shuffleBtn.classList.toggle('is-on', s.shuffle);
  el.shuffleBtn.setAttribute('aria-pressed', String(s.shuffle));
  el.repeatBtn.classList.toggle('is-on', s.repeat !== 'off');
  el.repeatBtn.classList.toggle('repeat-one', s.repeat === 'one');
  el.repeatBtn.setAttribute('aria-label', REPEAT_LABEL[s.repeat]);

  // Muted, the slider goes to zero and comes back to where it was - the icon,
  // the thumb and the sound are one control saying one thing.
  const shown = player.shownVolume();
  el.muteBtn.innerHTML = icon(shown === 0 ? 'volume-mute' : shown < 0.5 ? 'volume-low' : 'volume-high', 18);
  el.muteBtn.setAttribute('aria-label', shown === 0 ? 'Ton einschalten' : 'Stumm schalten');
  if (!volumeDragging) el.volume.value = String(Math.round(shown * 100));

  el.nowSource.textContent = s.source || 'Warteschlange';

  // A new track means new words, and a new book means new chapters. Both are
  // cheap when it is the same one.
  loadLyrics(track);
  loadChapters(track);

  // A book has no words to follow and its queue is a list of files nobody is
  // meant to see, so those two controls step aside for the chapter list.
  const isBook = !!(track && track.audiobookId);
  el.lyricsBtn.hidden = isBook;
  el.queueBtn.hidden = isBook;
  el.chaptersBtn.hidden = !isBook;
  el.lyricsBtn.disabled = !track;
  if (isBook) {
    closeLyrics();
    closeQueue();
  } else {
    closeChapters();
  }

  // Spoken word gets the 15-second skips instead of prev/next, shuffle and repeat:
  // the next *file* is not what "weiter" means mid-play, and a book plays in one
  // order. With nothing playing the bar keeps the music transport.
  const spoken = player.isSpoken(track);
  el.shuffleBtn.hidden = spoken;
  el.repeatBtn.hidden = spoken;
  el.prevBtn.hidden = spoken;
  el.nextBtn.hidden = spoken;
  el.back15Btn.hidden = !spoken;
  el.fwd15Btn.hidden = !spoken;
  el.speedBtn.hidden = !spoken;
  el.heardBtn.hidden = !spoken;
  el.speedBtn.textContent = speedLabel(player.speed());

  if (track) {
    el.nowArt.innerHTML = art(track.cover, track.album || track.title);

    // A book names chapter / book / author where a song names title / interpret /
    // album. Without chapter marks the book moves up and the album line stays empty.
    const chapter = isBook ? player.currentChapter() : null;
    el.nowTitle.textContent = chapter
      ? chapter.title || `Kapitel ${chapter.index + 1}`
      : track.title;

    // The album is its own span: the phone strip has room for the interpret only,
    // and half an album title says less than none. An episode links its show.
    const base = `/${spokenBase(track)}`;
    const bookLink = `<a href="${base}/books/${track.audiobookId}" data-link>${esc(track.book || track.title)}</a>`;
    const authorLink = track.bookAuthorId
      ? `<a href="${base}/authors/${track.bookAuthorId}" data-link>${esc(track.author)}</a>`
      : esc(track.author || '');
    el.nowArtist.innerHTML = isBook
      ? chapter
        ? `${bookLink}${track.author ? `<span class="now-album"> · ${authorLink}</span>` : ''}`
        : authorLink
      : track.podcastId
      ? `<a href="/podcasts/${track.podcastId}" data-link>${esc(track.artist)}</a>`
      : track.artistId
        ? `<a href="/artists/${track.artistId}" data-link>${esc(track.artist)}</a>${
            track.albumId
              ? `<span class="now-album"> · <a href="/albums/${track.albumId}" data-link>${esc(track.album)}</a></span>`
              : ''
          }`
        : esc(track.artist);
    // Spoken word is neither rated nor put into playlists, so the two controls
    // that offer exactly that have nothing to say about an episode.
    el.nowStars.innerHTML = spoken ? '' : starButtons(track.stars, track.id);
    el.nowAdd.hidden = spoken;
  } else {
    el.nowArt.innerHTML = '';
    el.nowTitle.textContent = 'Nichts ausgewählt';
    el.nowArtist.textContent = 'Wähle einen Titel aus der Bibliothek';
    el.nowStars.innerHTML = '';
    el.nowAdd.hidden = true;
  }

  markPlayingRow();
  renderQueue(s);
  renderBigView(s);
}

// #now-stars is itself the .stars container in the shell markup, so it takes
// the buttons only - wrapping them in a second .stars would nest the widget.
function starButtons(value, trackId) {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = stars(value, trackId);
  el.nowStars.dataset.starsFor = trackId;
  // Only the buttons come from the widget, so the waiting state has to be
  // carried onto the container by hand - it is the .stars element here.
  el.nowStars.classList.toggle(
    'waiting',
    wrapper.firstElementChild.classList.contains('waiting')
  );
  return wrapper.firstElementChild.innerHTML;
}

// The list a song really plays from gets the full amber; the same song in other
// lists is marked turned down, reading "that one, but running elsewhere".
function markPlayingRow() {
  const track = player.currentTrack();
  const fromHere = player.state.sourceKey === currentSourceKey();
  content.querySelectorAll('.track-row.item').forEach((row) => {
    const isPlaying = track && Number(row.dataset.trackId) === track.id;
    const elsewhere = !!isPlaying && !fromHere;
    row.classList.toggle('playing', !!isPlaying && fromHere);
    row.classList.toggle('playing-elsewhere', elsewhere);
    const index = row.querySelector('.track-index');
    if (!index) return;
    const existing = index.querySelector('.eq');
    if (isPlaying && !existing) {
      index.innerHTML = `<span class="eq${player.state.playing ? '' : ' paused'}${
        elsewhere ? ' elsewhere' : ''
      }"${elsewhere ? ' title="Läuft gerade - aus einer anderen Wiedergabeliste"' : ''}><span></span><span></span><span></span></span>`;
    } else if (isPlaying && existing) {
      existing.classList.toggle('paused', !player.state.playing);
      existing.classList.toggle('elsewhere', elsewhere);
      if (elsewhere) existing.title = 'Läuft gerade - aus einer anderen Wiedergabeliste';
      else existing.removeAttribute('title');
    } else if (!isPlaying && existing) {
      const i = Number(row.dataset.index);
      // The number is not always the position in the list - an album numbers by
      // tag, a podcast by episode - so the row carries it and this reads it back
      // instead of counting again.
      const shown = row.dataset.num ?? (view.tracks[i] ? i + 1 : '');
      index.innerHTML = `<button type="button" data-play-index="${i}" aria-label="Abspielen">
          <span class="num-label">${shown}</span>
          <span class="play-hint">${icon('play', 13)}</span>
        </button>`;
    }
  });
}

// --- Queue panel ------------------------------------------------------------

// A shuffled "Nicht bewertet" is a queue of 7500, and all of it was redrawn on every
// play/pause, volume step and rating. So the panel holds one page and gets the next
// when its end comes into view.
const QUEUE_PAGE = 100;
let queueShown = QUEUE_PAGE;

// What the drawn rows were made from. Play/pause, volume and a rating change none of
// it, so they only flip the running entry's equaliser instead of redrawing every row.
let drawnQueue = null;
let drawnQueueKey = '';

function renderQueue(s) {
  el.queueSource.textContent = s.source || 'Warteschlange';
  const key = [s.order.join(','), s.pos, s.shuffle].join('|');
  if (s.queue === drawnQueue && key === drawnQueueKey) {
    el.queueList.querySelector('.queue-item.playing .eq')?.classList.toggle('paused', !s.playing);
    return;
  }
  drawnQueue = s.queue;
  drawnQueueKey = key;
  const list = player.orderedQueue();

  if (!list.length) {
    el.queueList.innerHTML = '<div class="empty small"><p>Die Warteschlange ist leer.</p></div>';
    return;
  }

  // The panel starts at the running track: what was played before can be neither
  // moved nor usefully removed.
  const start = Math.max(0, s.pos);
  el.queueList.innerHTML = queueRows(list, start, start + queueShown, s);
}

// Rows `from` to `to` of the play order.
function queueRows(list, from, to, s) {
  const nextIndex = s.pos + 1;
  const header = (text) => `<div class="queue-section rack-label">${text}</div>`;

  return list
    .slice(from, to)
    .map((track, offset) => {
      // The index of the row *in the play order*, which is what every queue
      // call takes. Slicing the list off the front must not renumber it.
      const i = from + offset;
      const isCurrent = i === s.pos;
      const position = isCurrent
        ? `<span class="eq${s.playing ? '' : ' paused'}"><span></span><span></span><span></span></span>`
        : i - s.pos;
      // Only what is still to come can be moved: dragging the running track
      // would mean dropping it into a past it has already left.
      const grip = isCurrent
        ? ''
        : `<button type="button" class="icon-btn icon-btn-sm queue-drag" data-queue-drag="${i}"
            aria-label="Verschieben - mit den Pfeiltasten oder gezogen">${icon('grip', 15)}</button>`;
      const item = `<div class="queue-item${isCurrent ? ' playing' : ''}" data-queue-index="${i}">
          <span class="queue-pos">${position}</span>
          <span class="queue-text">
            <span class="queue-title">${esc(track.title)}</span>
            <span class="queue-artist">${esc(track.artist)}</span>
          </span>
          <span class="queue-actions">
            ${grip}
            <button type="button" class="icon-btn icon-btn-sm" data-queue-remove="${i}"
              aria-label="Aus der Warteschlange entfernen">${icon('x', 14)}</button>
          </span>
        </div>`;
      if (isCurrent) return header('Jetzt läuft') + item;
      return i === nextIndex ? header(`Als Nächstes${s.shuffle ? ' (gemischt)' : ''}`) + item : item;
    })
    .join('');
}

// Appended rather than redrawn, so a row being dragged to the edge keeps its handle.
el.queueList.addEventListener(
  'scroll',
  () => {
    const q = el.queueList;
    if (q.scrollTop + q.clientHeight < q.scrollHeight - 400) return;
    const s = player.state;
    const list = player.orderedQueue();
    const from = Math.max(0, s.pos) + queueShown;
    if (from >= list.length) return;
    q.insertAdjacentHTML('beforeend', queueRows(list, from, from + QUEUE_PAGE, s));
    queueShown += QUEUE_PAGE;
  },
  { passive: true }
);

el.queueList.addEventListener('click', (e) => {
  // The handle is a button of its own and its press is a drag or an arrow key,
  // never a jump - without this every drop would also start the track it landed
  // on.
  if (e.target.closest('[data-queue-drag]')) return;
  const remove = e.target.closest('[data-queue-remove]');
  if (remove) {
    e.stopPropagation();
    player.removeFromQueue(Number(remove.dataset.queueRemove));
    return;
  }
  const item = e.target.closest('[data-queue-index]');
  if (item) player.jumpTo(Number(item.dataset.queueIndex));
});

// --- Moving an entry --------------------------------------------------------
// Pointer events off a handle, not HTML5 drag-and-drop: that does not exist on a
// touch screen, and a drag from anywhere on the row is the same gesture as scrolling.

// The lowest position an entry may be dropped on: everything before the running
// track has already been played.
const firstMovable = () => player.state.pos + 1;

// Where a drop at `clientY` would land, as { index, below } of the row it is
// over. Past the last row it is the last row's underside.
function queueDropAt(clientY) {
  const rows = [...el.queueList.querySelectorAll('[data-queue-index]')];
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (clientY < rect.bottom) {
      return { row, below: clientY > rect.top + rect.height / 2 };
    }
  }
  const last = rows[rows.length - 1];
  return last ? { row: last, below: true } : null;
}

// The index the entry ends up at, from the row it was dropped on. Dropping
// below a row means "after it", and taking the entry out first shifts
// everything behind it up by one.
function queueTargetIndex(from, drop) {
  let target = Number(drop.row.dataset.queueIndex) + (drop.below ? 1 : 0);
  if (from < target) target -= 1;
  return Math.max(firstMovable(), target);
}

// Drawn from the index the entry would really get, not the row under the pointer,
// so a clamped drop cannot promise otherwise and a no-op drop promises nothing.
function markDrop(from, drop) {
  el.queueList.querySelectorAll('.drop-above, .drop-below')
    .forEach((r) => r.classList.remove('drop-above', 'drop-below'));
  if (!drop) return;
  const to = queueTargetIndex(from, drop);
  if (to === from) return;
  const row = el.queueList.querySelector(`[data-queue-index="${to}"]`);
  if (row) row.classList.add(to > from ? 'drop-below' : 'drop-above');
}

// How close to the edge of the panel a drag has to come before the list follows
// it, and how fast it then does, in pixels per frame.
const EDGE_SCROLL_ZONE = 44;
const EDGE_SCROLL_STEP = 6;

let queueDrag = null;

// Driven by a frame loop rather than by pointermove, so a finger held still at
// the edge keeps scrolling a long queue.
function edgeScroll() {
  if (!queueDrag || !queueDrag.speed) return;
  el.queueList.scrollTop += queueDrag.speed;
  markDrop(queueDrag.from, queueDropAt(queueDrag.clientY));
  requestAnimationFrame(edgeScroll);
}

el.queueList.addEventListener('pointerdown', (e) => {
  const handle = e.target.closest('[data-queue-drag]');
  if (!handle || e.button > 0) return;
  // Or the browser starts selecting text instead of following the finger.
  e.preventDefault();
  const row = handle.closest('[data-queue-index]');
  queueDrag = { from: Number(row.dataset.queueIndex), speed: 0, clientY: e.clientY };
  handle.setPointerCapture(e.pointerId);
  row.classList.add('dragging');
});

el.queueList.addEventListener('pointermove', (e) => {
  if (!queueDrag) return;
  queueDrag.clientY = e.clientY;
  markDrop(queueDrag.from, queueDropAt(e.clientY));

  const rect = el.queueList.getBoundingClientRect();
  const wasScrolling = queueDrag.speed !== 0;
  queueDrag.speed = e.clientY < rect.top + EDGE_SCROLL_ZONE
    ? -EDGE_SCROLL_STEP
    : e.clientY > rect.bottom - EDGE_SCROLL_ZONE
      ? EDGE_SCROLL_STEP
      : 0;
  if (queueDrag.speed && !wasScrolling) edgeScroll();
});

el.queueList.addEventListener('pointerup', (e) => {
  if (!queueDrag) return;
  const { from } = queueDrag;
  const drop = queueDropAt(e.clientY);
  endQueueDrag();
  if (drop) player.moveInQueue(from, queueTargetIndex(from, drop));
});

el.queueList.addEventListener('pointercancel', endQueueDrag);

function endQueueDrag() {
  queueDrag = null;
  markDrop(-1, null);
  el.queueList.querySelectorAll('.dragging').forEach((r) => r.classList.remove('dragging'));
}

// Arrow keys on the handle move the entry one step. The row is redrawn under the
// press, so the focus is put back by hand or every second step would go nowhere.
el.queueList.addEventListener('keydown', (e) => {
  const handle = e.target.closest('[data-queue-drag]');
  if (!handle || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const from = Number(handle.dataset.queueDrag);
  const to = Math.max(firstMovable(), Math.min(player.state.order.length - 1, from + (e.key === 'ArrowUp' ? -1 : 1)));
  if (to === from) return;
  // Stepping past the last drawn row has to draw it, or the focus has nowhere to go.
  queueShown = Math.max(queueShown, to - Math.max(0, player.state.pos) + 1);
  player.moveInQueue(from, to);
  el.queueList.querySelector(`[data-queue-drag="${to}"]`)?.focus();
});

// ============================================================================
// Lyrics
// ============================================================================
// The words come only from the audio file. The text is fetched per song, so the
// track projections every list selects stay small; `lines` carries a time per
// entry when the file knows it, and is empty when it only knows the words.

// How far ahead of the singing a line is shown, so it is read before it is sung;
// the same number as the Android client. Lines under a second apart show early.
const LYRICS_LEAD = 1;

// `lines` empty with `text` set means "there, but not timed". `offset` is the
// song's own correction (positive = later), applied against LYRICS_LEAD, so zero
// means the lead alone - which is why the control shows 0,0 rather than 1,0.
const lyricState = {
  trackId: null, text: '', lines: [], loading: false, error: '', at: -1, offset: 0, reviewable: false,
};

// Counts the fetches, so a slow answer for the previous track cannot land on
// top of the current one - the same guard the router uses.
let lyricSeq = 0;

// Reading ahead wins over following along. A smooth scroll fires `scroll` for a
// few hundred ms, so `autoScrollUntil` marks those events as the app's own.
const SCROLL_PAUSE = 5000;
const AUTO_SCROLL_MS = 900;
let scrolledAt = 0;
let autoScrollUntil = 0;

// Setting `currentTime` lands on the nearest decodable frame, some 25 ms short for
// an mp3, which lights the line above the tapped one. No lyric holds two lines
// 50 ms apart, so this nudge never overshoots.
const SEEK_NUDGE = 0.05;

function lyricsOpen() {
  return el.lyrics.classList.contains('open');
}

// Fetches the lyrics of `track`, unless they are the ones already held.
function loadLyrics(track) {
  const id = track ? track.id : null;
  if (lyricState.trackId === id) return;

  Object.assign(lyricState, {
    trackId: id, text: '', lines: [], loading: false, error: '', at: -1, offset: 0, reviewable: false,
  });
  renderLyrics();
  if (!track || !track.hasLyrics) return;

  lyricState.loading = true;
  const seq = (lyricSeq += 1);
  renderLyrics();
  api
    .lyrics(track.id)
    .then(({ lyrics }) => {
      if (seq !== lyricSeq) return;
      showLyrics(lyrics);
    })
    .catch((err) => {
      if (seq !== lyricSeq) return;
      lyricState.loading = false;
      // Not "the file has no text": it has one, it just did not arrive.
      lyricState.error = errorText(err);
      renderLyrics();
    });
}

function showLyrics(lyrics) {
  Object.assign(lyricState, {
    text: lyrics.text,
    lines: lyrics.lines || [],
    offset: Number(lyrics.offset) || 0,
    reviewable: !!lyrics.reviewable,
    loading: false,
  });
  renderLyrics();
  paintLyricPosition(player.state.currentTime, true);
}

// The text is shown in two places - the side panel and the big view's Songtext
// tab - so it is rendered once and written into both. Whichever of the two is
// on screen is the one that scrolls along; the other just holds the same lines.
function lyricBoxes() {
  return [el.lyricsBody, el.bigLyrics];
}

// The box the reader is actually looking at, or null when neither is up.
function activeLyricBox() {
  if (bigViewTab() === 'lyrics') return el.bigLyrics;
  if (lyricsOpen()) return el.lyricsBody;
  return null;
}

function setLyricsHtml(html) {
  lyricBoxes().forEach((box) => { box.innerHTML = html; });
}

function renderLyrics() {
  const track = player.currentTrack();
  el.lyricsTitle.textContent = track ? track.title : 'Nichts ausgewählt';

  const note = (message) => `<div class="empty small"><p>${esc(message)}</p></div>`;
  if (!track) {
    setLyricsHtml(note('Spiele einen Song ab, um seinen Text zu sehen.'));
  } else if (lyricState.loading) {
    setLyricsHtml('<div class="loading">Wird geladen …</div>');
  } else if (lyricState.error) {
    setLyricsHtml(note(`Songtext nicht geladen: ${lyricState.error}`));
  } else if (lyricState.lines.length) {
    // A timed line is a button because it is somewhere to jump to. An instrumental
    // gap stays a paragraph: eight pixels tall, nothing anybody aims at.
    setLyricsHtml(`<div class="lyric-lines">${lyricState.lines
      .map((line, i) =>
        line.text
          ? `<button type="button" class="lyric-line" data-line="${i}" data-at="${line.time}">${esc(
              line.text
            )}</button>`
          : `<p class="lyric-line is-gap" data-line="${i}"></p>`
      )
      .join('')}</div>`);
  } else if (lyricState.text) {
    setLyricsHtml(`<div class="lyric-lines is-plain">${lyricState.text
      .split(/\r?\n/)
      .map((line) => `<p class="lyric-line${line.trim() ? '' : ' is-gap'}">${esc(line)}</p>`)
      .join('')}</div>`);
  } else {
    setLyricsHtml(note(
      'In dieser Datei steckt kein Songtext. Sonorus liest nur, was die Datei selbst mitbringt.'
    ));
  }
  lyricState.at = -1;
  paintLyricPosition(player.state.currentTime, true);
  renderOffsetToggles();
}

// The playhead as the text sees it. One function, so every view agrees on the
// current line and the seek below can invert exactly this.
function lyricTime(time) {
  return time + LYRICS_LEAD - lyricState.offset;
}

// The line being sung at `time`, or -1 before the first one. The list is sorted,
// so the walk stops at the first line that is still ahead.
function lineAt(time) {
  const at = lyricTime(time);
  let found = -1;
  for (let i = 0; i < lyricState.lines.length; i += 1) {
    if (lyricState.lines[i].time > at) break;
    found = i;
  }
  return found;
}

// Called on every timeupdate, so it does nothing at all unless the line
// actually changed.
function paintLyricPosition(time, force = false) {
  if (!lyricState.lines.length) {
    if (force) setNowLine('');
    return;
  }
  const at = lineAt(time);
  if (at === lyricState.at && !force) return;
  lyricState.at = at;

  setNowLine(at >= 0 ? lyricState.lines[at].text : '');

  lyricBoxes().forEach((box) => {
    box.querySelectorAll('.lyric-line').forEach((line, i) => {
      line.classList.toggle('is-now', i === at);
      line.classList.toggle('is-past', i < at);
    });
  });

  // Only the box on screen follows along, and only while nobody is reading
  // somewhere else in it.
  const box = activeLyricBox();
  if (!box || at < 0 || Date.now() - scrolledAt < SCROLL_PAUSE) return;
  const current = box.querySelectorAll('.lyric-line')[at];
  if (!current) return;
  autoScrollUntil = Date.now() + AUTO_SCROLL_MS;
  box.scrollTo({
    top: current.offsetTop - box.clientHeight / 2 + current.offsetHeight / 2,
    behavior: 'smooth',
  });
}

// The one line the fullscreen player on a phone shows between the artwork and
// the title. `is-on` rather than `hidden`, because the display rule that brings
// it back in the full screen would win over the attribute.
function setNowLine(text) {
  el.nowLine.textContent = text;
  el.nowLine.classList.toggle('is-on', !!text);
  // The same line under the artwork of the big view's player tab.
  el.bigviewLine.textContent = text;
  el.bigviewLine.classList.toggle('is-on', !!text);
}

// Both boxes carry the same text, so both get the same two handlers.
lyricBoxes().forEach((box) => {
  box.addEventListener('scroll', () => {
    if (Date.now() < autoScrollUntil) return;
    scrolledAt = Date.now();
  }, { passive: true });

  // Clicking a timed line jumps to it; untimed lines carry no `data-at`.
  box.addEventListener('click', (event) => {
    const line = event.target.closest('.lyric-line[data-at]');
    if (!line) return;
    // Not the line's own stamp: the text runs LYRICS_LEAD ahead, so the stamp
    // would light the next line on a dense song. lyricTime() read backwards.
    const at = Math.max(
      0,
      Number(line.dataset.at) - LYRICS_LEAD + lyricState.offset + SEEK_NUDGE
    );
    player.seekToTime(at);
    // A tapped line ends the reading pause, so the text follows along again.
    scrolledAt = 0;
    paintLyricPosition(at, true);
  });
});

function openLyrics() {
  if (lyricsOpen()) return;
  // Two panels in the same place would stack; the queue is the one that gives.
  closeQueue();
  el.lyrics.classList.add('open');
  el.lyricsBtn.setAttribute('aria-pressed', 'true');
  scrolledAt = 0;
  paintLyricPosition(player.state.currentTime, true);
  renderOffsetToggles();
  pushOverlay('lyrics', closeLyrics);
}

function closeLyrics() {
  if (!lyricsOpen()) return;
  el.lyrics.classList.remove('open');
  el.lyricsBtn.setAttribute('aria-pressed', 'false');
  forgetOverlay('lyrics');
  renderOffsetToggles();
}

function toggleLyrics() {
  if (lyricsOpen()) closeLyrics();
  else openLyrics();
}

el.lyricsBtn.addEventListener('click', toggleLyrics);
el.nowLine.addEventListener('click', (e) => {
  // Inside the full screen the line sits on top of the artwork's gesture area,
  // so the tap must not travel on and reopen anything underneath.
  e.stopPropagation();
  openLyrics();
});
document.getElementById('lyrics-close').addEventListener('click', closeLyrics);

// --- Moving the text against the song ---------------------------------------
// Files disagree about where a line belongs, so every song carries its own
// correction, on the server so phone and desktop agree. No backdrop on purpose:
// the lines keep running, and watching them against the music is how to set it.

const OFFSET_STEP = 0.1;
const OFFSET_MAX = 5;

const offsetEl = {
  panel: document.getElementById('lyric-offset'),
  value: document.getElementById('lyric-offset-value'),
  range: document.getElementById('lyric-offset-range'),
  toggles: [
    document.getElementById('lyrics-offset-toggle'),
    document.getElementById('bigview-offset'),
  ],
};

// Up here with the offset's buttons: renderOffsetToggles draws both.
const reviewButtons = [
  document.getElementById('lyrics-review'),
  document.getElementById('bigview-review'),
];

function offsetOpen() {
  return !offsetEl.panel.hidden;
}

// Only a timed lyric has anything to shift, and only while one of the two text
// views is up is there anything to watch it against.
function offsetAvailable() {
  return lyricState.lines.length > 0 && (lyricsOpen() || bigViewTab() === 'lyrics');
}

function formatOffset(seconds) {
  const sign = seconds > 0 ? '+' : seconds < 0 ? '\u2212' : '';
  return `${sign}${Math.abs(seconds).toFixed(1).replace('.', ',')} s`;
}

// The written value trails the slider by a moment: the point of the control is
// to be dragged while the song plays, and a request per tenth of a second would
// be a request per pixel.
let offsetSaveTimer = null;
function saveOffset(trackId, seconds) {
  clearTimeout(offsetSaveTimer);
  offsetSaveTimer = setTimeout(() => {
    api.saveLyricsOffset(trackId, seconds).catch((err) => toast(`Versatz nicht gespeichert: ${errorText(err)}`, 'err'));
  }, 500);
}

function setOffset(seconds, { write = true } = {}) {
  const clamped = Math.max(-OFFSET_MAX, Math.min(OFFSET_MAX, seconds));
  // A tenth, taken through integers: 0.1 + 0.2 is not 0.3 in binary, and the
  // slider would come to rest between two notches.
  const value = Math.round(clamped * 10) / 10;
  const trackId = lyricState.trackId;
  lyricState.offset = value;
  offsetEl.value.textContent = formatOffset(value);
  offsetEl.range.value = String(value);
  // The line under the light changes with the number, which is the whole point.
  paintLyricPosition(player.state.currentTime, true);
  if (write && trackId) saveOffset(trackId, value);
}

function renderOffsetToggles() {
  const usable = offsetAvailable();
  offsetEl.toggles.forEach((btn) => {
    btn.hidden = !usable;
    btn.setAttribute('aria-pressed', String(offsetOpen()));
    btn.classList.toggle('is-on', offsetOpen());
  });
  if (!usable && offsetOpen()) closeOffset();
  // Shown at the same moments as the offset, so it is drawn with it.
  const reviewable = lyricState.reviewable && (lyricsOpen() || bigViewTab() === 'lyrics');
  reviewButtons.forEach((btn) => { btn.hidden = !reviewable; });
}

// --- Judging lyrics from a .lrc ---------------------------------------------
// The .lrc files were fetched from a community database, and many do not fit. A verdict
// keeps them for good or takes them off at once; the files themselves are dealt with
// later from the workstation, since the music folder is read-only here.

function reviewLyricsDialog() {
  const trackId = lyricState.trackId;
  if (!trackId || !lyricState.reviewable) return;
  modal({
    title: 'Passt der Songtext?',
    body: `<button type="button" class="picker-item" data-fits="yes">
        ${icon('check', 17)}<span>Passt<span class="picker-sub">Wird vorgemerkt, um ihn fest in die Datei zu übernehmen.</span></span>
      </button>
      <button type="button" class="picker-item" data-fits="no">
        ${icon('x', 17)}<span>Passt nicht<span class="picker-sub">Der Songtext wird entfernt.</span></span>
      </button>`,
    onOpen(root) {
      root.querySelectorAll('[data-fits]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          closeModal();
          const fits = btn.dataset.fits === 'yes';
          try {
            const { lyrics } = await api.reviewLyrics(trackId, fits);
            // The song may have moved on while the answer was under way.
            if (lyricState.trackId === trackId) showLyrics(lyrics);
            toast(fits ? 'Songtext vorgemerkt.' : 'Songtext entfernt.');
          } catch (err) {
            toast(`Nicht gespeichert: ${errorText(err)}`, 'err');
          }
        });
      });
    },
  });
}

reviewButtons.forEach((btn) => btn.addEventListener('click', reviewLyricsDialog));

function openOffset() {
  if (offsetOpen() || !offsetAvailable()) return;
  setOffset(lyricState.offset, { write: false });
  offsetEl.panel.hidden = false;
  renderOffsetToggles();
  pushOverlay('lyric-offset', closeOffset);
}

function closeOffset() {
  if (!offsetOpen()) return;
  offsetEl.panel.hidden = true;
  forgetOverlay('lyric-offset');
  renderOffsetToggles();
}

offsetEl.toggles.forEach((btn) =>
  btn.addEventListener('click', () => (offsetOpen() ? closeOffset() : openOffset()))
);
document.getElementById('lyric-offset-close').addEventListener('click', closeOffset);
document
  .getElementById('lyric-offset-earlier')
  .addEventListener('click', () => setOffset(lyricState.offset - OFFSET_STEP));
document
  .getElementById('lyric-offset-later')
  .addEventListener('click', () => setOffset(lyricState.offset + OFFSET_STEP));
document
  .getElementById('lyric-offset-reset')
  .addEventListener('click', () => setOffset(0));
offsetEl.range.addEventListener('input', () => setOffset(Number(offsetEl.range.value)));

// ============================================================================
// Level meter and visualizer
// ============================================================================

const meterCtx = el.meter.getContext('2d');
let visualizerCanvas = null;

function accentColor() {
  return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#f5a524';
}

function drawBars(canvasCtx, width, height, data, barCount, mirrored) {
  canvasCtx.clearRect(0, 0, width, height);
  if (!data) return;

  const gap = Math.max(1, Math.round(width / barCount / 6));
  const barWidth = (width - gap * (barCount - 1)) / barCount;
  const color = accentColor();

  for (let i = 0; i < barCount; i += 1) {
    // The low bins carry almost all the energy in music, so sample the first
    // half of the spectrum on a curve instead of linearly.
    const t = i / barCount;
    const bin = Math.floor(t ** 1.6 * (data.length * 0.7));
    const value = data[bin] / 255;
    const barHeight = Math.max(1.5, value * height * (mirrored ? 0.5 : 1));
    const x = i * (barWidth + gap);

    canvasCtx.fillStyle = color;
    canvasCtx.globalAlpha = 0.35 + value * 0.65;
    if (mirrored) {
      canvasCtx.fillRect(x, height / 2 - barHeight, barWidth, barHeight * 2);
    } else {
      canvasCtx.fillRect(x, height - barHeight, barWidth, barHeight);
    }
  }
  canvasCtx.globalAlpha = 1;
}

// The loop only runs while there is something to draw, to spare a phone's battery:
// below 900 px the level meter is hidden, and with nothing playing there are no levels.
let frameHandle = null;

function startFrames() {
  if (frameHandle === null) frameHandle = requestAnimationFrame(frame);
}

function frame() {
  frameHandle = null;
  // offsetParent is null for a display: none element, which is exactly what the
  // narrow layout does to the meter.
  const onScreen = el.meter.offsetParent !== null;
  const data = player.state.playing ? player.levels() : null;

  if (onScreen) drawBars(meterCtx, el.meter.width, el.meter.height, data, 18, false);

  if (visualizerCanvas) {
    const c = visualizerCanvas;
    if (c.width !== c.clientWidth * 2 || c.height !== c.clientHeight * 2) {
      c.width = c.clientWidth * 2;
      c.height = c.clientHeight * 2;
    }
    drawBars(c.getContext('2d'), c.width, c.height, data, 64, true);
  }

  // The frame after playback stopped has already cleared both canvases, so this
  // is the one that may park the loop. renderPlayer starts it again.
  if (data && (onScreen || visualizerCanvas)) startFrames();
}
startFrames();

// ============================================================================
// The big view (desktop): the song, its text, the visualizer
// ============================================================================
// Takes the content area and leaves the sidebar and topbar standing, so the library
// is one click away. Phones use the sheet instead, whose gestures the tabs would fight.

const BIG_TABS = ['player', 'lyrics', 'visual'];
let bigTab = 'player';

function bigViewOpen() {
  return !el.bigview.hidden;
}

// Which tab is on screen right now, or '' while the big view is closed - the
// lyrics scrolling asks this to know which of its two boxes to follow.
function bigViewTab() {
  return bigViewOpen() ? bigTab : '';
}

function setBigTab(tab) {
  bigTab = BIG_TABS.includes(tab) ? tab : 'player';
  el.bigview.querySelectorAll('.bigview-tab').forEach((b) => {
    const on = b.dataset.bigtab === bigTab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  el.bigview.querySelectorAll('.bigview-pane').forEach((pane) => {
    pane.hidden = pane.dataset.pane !== bigTab;
  });
  // The visualizer only draws while its own tab is up; the frame loop parks
  // itself as soon as no canvas is asking for it.
  visualizerCanvas = bigTab === 'visual' ? el.bigviewCanvas : null;
  if (bigTab === 'lyrics') {
    scrolledAt = 0;
    paintLyricPosition(player.state.currentTime, true);
  }
  renderOffsetToggles();
  startFrames();
}

function openBigView(tab) {
  const wasOpen = bigViewOpen();
  // On a phone the transport can be blown up into a sheet over everything, and
  // the big view sits in the page underneath it - so the sheet gives way.
  collapsePlayer();
  el.bigview.hidden = false;
  content.hidden = true;
  setBigTab(tab || bigTab);
  renderBigView(player.state);
  if (!wasOpen) pushOverlay('bigview', closeBigView, { onDesktop: true });
}

function closeBigView() {
  if (!bigViewOpen()) return;
  el.bigview.hidden = true;
  content.hidden = false;
  visualizerCanvas = null;
  forgetOverlay('bigview');
  renderOffsetToggles();
}

function toggleBigView(tab) {
  // Pressing the same tab's key again puts it away; another tab switches.
  if (bigViewOpen() && (!tab || tab === bigTab)) closeBigView();
  else openBigView(tab);
}

// What is playing, in the size the big view has room for. Called from
// renderPlayer, so it follows the track like every other part of the bar.
function renderBigView(s) {
  if (!bigViewOpen()) return;
  const track = s.queue[s.order[s.pos]] || null;
  el.bigviewArt.innerHTML = art(track ? track.cover : '', track ? track.album || track.title : '?');

  // The same three things the bar names, in the same order - a book reads
  // chapter / book / author where a song reads title / interpret / album.
  const chapter = track && track.audiobookId ? player.currentChapter() : null;
  el.bigviewTitle.textContent = !track
    ? 'Nichts ausgewählt'
    : chapter
      ? chapter.title || `Kapitel ${chapter.index + 1}`
      : track.title;
  el.bigviewSub.textContent = !track
    ? 'Wähle einen Titel aus der Bibliothek'
    : track.audiobookId
      ? [chapter ? track.book : '', track.author].filter(Boolean).join(' · ')
      : [track.artist, track.album].filter(Boolean).join(' · ');
}

el.bigview.addEventListener('click', (e) => {
  const tab = e.target.closest('[data-bigtab]');
  if (tab) setBigTab(tab.dataset.bigtab);
});
document.getElementById('bigview-close').addEventListener('click', closeBigView);

// The bar's title opens the big view (on a phone that tap belongs to the sheet).
// Not toggleBigView('player'): from another tab that switches instead of closing.
function toggleFromBar() {
  if (bigViewOpen()) closeBigView();
  else openBigView('player');
}

el.nowTitle.addEventListener('click', () => {
  if (compact.matches) return;
  toggleFromBar();
});
el.nowTitle.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  if (!compact.matches) toggleFromBar();
});

// ============================================================================
// Topbar, account menu, theme, shortcuts
// ============================================================================

const searchInput = document.getElementById('search-input');
let searchTimer = null;

document.getElementById('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  navigate(`/search?q=${encodeURIComponent(searchInput.value)}`);
});

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const value = searchInput.value.trim();
  searchTimer = setTimeout(() => {
    if (!value) return;
    navigate(`/search?q=${encodeURIComponent(value)}`, {
      replace: window.location.pathname === '/search',
    });
  }, 320);
});

document.getElementById('nav-back').addEventListener('click', () => window.history.back());
document.getElementById('nav-forward').addEventListener('click', () => window.history.forward());
// The drawer covers part of the screen, so tapping the rest of it is the way
// out - and so is the phone's back button, which is why it is an overlay. The
// scrim only exists while it is open (see .sidebar-backdrop).
function openSidebar() {
  if (sidebar.classList.contains('open')) return;
  sidebar.classList.add('open');
  pushOverlay('sidebar', closeSidebar);
}

function closeSidebar() {
  if (!sidebar.classList.contains('open')) return;
  sidebar.classList.remove('open');
  forgetOverlay('sidebar');
}

document.getElementById('menu-toggle').addEventListener('click', () => {
  if (sidebar.classList.contains('open')) closeSidebar();
  else openSidebar();
});
document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebar);

// Folding is desktop only - on a phone the sidebar is a drawer. Folded, it keeps
// a rail with this one button, so there is a single toggle in a single place.
const shellEl = document.querySelector('.shell');
const foldBtn = document.getElementById('sidebar-collapse');

// `animate: false` because the saved state arrives after the first paint, and the
// sidebar would visibly fold away on every load. Two frames: the class has to
// survive the style recalculation the width change itself causes.
function applySidebarCollapsed(collapsed, { animate = true } = {}) {
  if (!animate) {
    shellEl.classList.add('fold-instant');
    requestAnimationFrame(() =>
      requestAnimationFrame(() => shellEl.classList.remove('fold-instant'))
    );
  }
  shellEl.classList.toggle('sidebar-folded', collapsed);
  const label = collapsed ? 'Seitenleiste einblenden' : 'Seitenleiste einklappen';
  foldBtn.setAttribute('aria-label', label);
  foldBtn.title = label;
  foldBtn.setAttribute('aria-expanded', String(!collapsed));
}

function setSidebarCollapsed(collapsed) {
  applySidebarCollapsed(collapsed);
  setPref('sidebarCollapsed', collapsed);
}

foldBtn.addEventListener('click', () =>
  setSidebarCollapsed(!shellEl.classList.contains('sidebar-folded'))
);

// Theme switch
function applyTheme(choice) {
  const resolved =
    choice === 'system'
      ? window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
      : choice;
  document.documentElement.setAttribute('data-theme', resolved);
  try {
    localStorage.setItem('sonorus-theme', choice);
  } catch {
    // storage disabled - the choice just will not persist
  }
  document.querySelectorAll('[data-theme-choice]').forEach((b) =>
    b.classList.toggle('active', b.dataset.themeChoice === choice)
  );
}

// Delegated, because the topbar switch is dropped on a narrow screen and the
// one under Einstellungen - the only way to the theme from a phone - is drawn
// by a view long after this runs.
document.addEventListener('click', (e) => {
  const choice = e.target.closest('[data-theme-choice]');
  if (choice) applyTheme(choice.dataset.themeChoice);
});

// Delegated for the same reason. The running track reopens at the new quality,
// position kept, so the setting can be tried without stopping the music.
document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-quality-choice]');
  if (!button) return;
  const chosen = qualityPref.set(button.dataset.qualityChoice);
  document.querySelectorAll('[data-quality-choice]').forEach((b) =>
    b.classList.toggle('active', b.dataset.qualityChoice === chosen)
  );
  const hint = document.querySelector('[data-quality-hint]');
  if (hint) {
    hint.textContent = qualityPref.QUALITIES.find((q) => q.value === chosen)?.hint || '';
  }
  player.reopenAtCurrentQuality();
  toast(`Qualität: ${qualityPref.labelOf(chosen)}`);
});

document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-loudness-choice]');
  if (!button) return;
  const chosen = loudnessPref.set(button.dataset.loudnessChoice);
  document.querySelectorAll('[data-loudness-choice]').forEach((b) =>
    b.classList.toggle('active', b.dataset.loudnessChoice === chosen)
  );
  player.relevel();
});

// Account menu
const avatarBtn = document.getElementById('avatar-btn');
const userDropdown = document.getElementById('user-dropdown');

function renderAccount() {
  const user = shell.user;
  const initial = (user.displayName || user.username).charAt(0).toUpperCase();
  const avatarInner = user.avatar ? `<img src="${esc(user.avatar)}" alt="" />` : esc(initial);
  document.getElementById('topbar-avatar').innerHTML = avatarInner;

  userDropdown.innerHTML = `<div class="dropdown-user">
      <span class="avatar avatar-md">${avatarInner}</span>
      <span class="dropdown-user-text">
        <span class="dropdown-user-name">${esc(user.displayName || user.username)}${
          user.isAdmin ? ' <span class="badge admin">Admin</span>' : ''
        }</span>
        <span class="dropdown-user-sub">@${esc(user.username)}</span>
      </span>
    </div>
    <a href="/profile" class="dropdown-item" data-link>${icon('user', 16)} Profil</a>
    ${
      user.isAdmin
        ? `<a href="/accounts" class="dropdown-item" data-link>${icon('users', 16)} Konten</a>`
        : ''
    }
    <!-- The two topbar links, for the screens the topbar drops them on. Hidden
         wherever the icons themselves fit, so nothing is offered twice. -->
    <a href="/stats" class="dropdown-item only-compact" data-link>${icon('chart', 16)} Statistik</a>
    <a href="/settings" class="dropdown-item only-compact" data-link>${icon('settings', 16)} Einstellungen</a>
    <button type="button" class="dropdown-item" data-shortcuts>${icon('list', 16)} Tastaturkürzel</button>
    <div class="dropdown-sep"></div>
    <form method="post" action="/logout">
      <button type="submit" class="dropdown-item danger">${icon('logout', 16)} Abmelden</button>
    </form>`;
}

avatarBtn.addEventListener('click', () => {
  const open = userDropdown.hidden;
  userDropdown.hidden = !open;
  avatarBtn.setAttribute('aria-expanded', String(open));
});

document.addEventListener('click', (e) => {
  if (!userDropdown.hidden && !e.target.closest('#user-menu')) {
    userDropdown.hidden = true;
    avatarBtn.setAttribute('aria-expanded', 'false');
  }
  if (e.target.closest('[data-shortcuts]')) showShortcuts();
});

const SHORTCUTS = [
  ['Leertaste', 'Wiedergabe / Pause'],
  ['← / →', '5 Sekunden zurück / vor'],
  ['Umschalt + ← / →', 'Vorheriger / nächster Titel'],
  ['1 - 5', 'Aktuellen Titel bewerten'],
  ['0', 'Bewertung entfernen'],
  ['S', 'Zufallswiedergabe umschalten'],
  ['R', 'Wiederholen umschalten'],
  ['M', 'Stummschalten'],
  ['Q', 'Warteschlange ein- / ausblenden'],
  ['L', 'Songtext ein- / ausblenden'],
  ['V', 'Vollbild'],
  ['/', 'Suche'],
  ['Strg + F', 'In der Liste auf dem Bildschirm suchen'],
];

const VIDEO_SHORTCUTS = [
  ['Leertaste / K', 'Wiedergabe / Pause'],
  ['← / →', '10 Sekunden zurück / vor'],
  ['↑ / ↓', 'Lauter / leiser'],
  ['0 - 9', 'Zu 0 % bis 90 % springen'],
  ['F', 'Vollbild'],
  ['C', 'Untertitel wechseln'],
  ['N', 'Nächste Folge'],
  ['Esc', 'Player verlassen'],
];

function showShortcuts() {
  const rows = (list) =>
    list
      .map(
        ([key, what]) => `<div class="setting-row">
          <span class="setting-label">${esc(what)}</span>
          <kbd class="rack-label">${esc(key)}</kbd>
        </div>`
      )
      .join('');
  modal({
    title: 'Tastaturkürzel',
    body: `<div class="picker-list">${rows(SHORTCUTS)}
      <span class="rack-label shortcuts-gap">Video</span>
      ${rows(VIDEO_SHORTCUTS)}</div>`,
    footer: '<button type="button" class="btn btn-primary" data-close>Schließen</button>',
  });
}

// Menu and dialog actions are not awaited by anyone, so a failed request would otherwise fail silently.
window.addEventListener('unhandledrejection', (e) => {
  if (e.reason instanceof ApiError) toast(errorText(e.reason), 'err');
});

document.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  // Searching inside the list on screen. Taken from the browser only when there
  // is a list to search - on a settings page Ctrl+F still opens the browser's
  // own find, which is the right thing there.
  if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
    if (find.open()) e.preventDefault();
    return;
  }
  if (e.key === 'Escape' && find.isOpen()) {
    find.close();
    return;
  }
  if (e.defaultPrevented) return; // the focused element already took it

  if (e.key === '/' && !typing) {
    e.preventDefault();
    searchInput.focus();
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector('.modal-backdrop')) return;
  // The video player takes the keyboard for itself while it is open.
  if (document.body.classList.contains('watching')) return;

  switch (e.key) {
    case ' ':
      e.preventDefault();
      player.toggle();
      break;
    case 'ArrowRight':
      e.preventDefault();
      if (e.shiftKey) player.next(true);
      else player.seekTo((player.state.currentTime + 5) / (player.state.duration || 1));
      break;
    case 'ArrowLeft':
      e.preventDefault();
      if (e.shiftKey) player.previous();
      else player.seekTo((player.state.currentTime - 5) / (player.state.duration || 1));
      break;
    case 's':
      player.setShuffle(!player.state.shuffle);
      break;
    case 'r':
      player.cycleRepeat();
      break;
    case 'm':
      player.toggleMute();
      break;
    case 'q':
      toggleQueue();
      break;
    case 'l':
      toggleLyrics();
      break;
    case 'v':
      toggleBigView();
      break;
    default: {
      if (/^[0-5]$/.test(e.key)) {
        const track = player.currentTrack();
        if (track && !player.isSpoken(track)) rate(track.id, Number(e.key));
      }
    }
  }
});

// ============================================================================
// Boot
// ============================================================================

async function boot() {
  let data;
  try {
    data = await api.bootstrap();
  } catch (err) {
    content.innerHTML = `<div class="empty"><h3>Verbindung fehlgeschlagen</h3><p>${esc(errorText(err))}</p></div>`;
    return;
  }

  shell.user = data.user;
  shell.siteName = data.siteName;
  shell.playlists = data.playlists;
  shell.starCounts = data.stars;
  shell.issues = data.issues;
  shell.missing = data.missing;
  shell.prefs = data.prefs || {};

  let savedTheme = null;
  try {
    savedTheme = localStorage.getItem('sonorus-theme');
  } catch {
    savedTheme = null;
  }
  applyTheme(['light', 'dark', 'system'].includes(savedTheme) ? savedTheme : 'dark');

  // The full placeholder is cut off after "Titel, Interpret, A" in the width a
  // phone leaves the search field, and half a sentence reads like a fault.
  if (compact.matches) searchInput.placeholder = 'Suchen';

  paintIcons(document);
  applySidebarCollapsed(!!shell.prefs.sidebarCollapsed, { animate: false });
  initHistory();
  renderAccount();
  renderSidebar();

  player.onChange(renderPlayer);
  await player.restore(data.prefs);
  renderPlayer(player.state);
  if (wasOpen()) openPlayer({ instant: true });

  await render();

  // Anything rated in a dead spot the last time this page was open.
  flushRatings();

  // A scan kicked off by the server on start finishes without anyone watching;
  // refresh the shell once it is done so the counts are right.
  if (data.scan.running) {
    const poll = setInterval(async () => {
      try {
        const { scan } = await api.scanStatus();
        if (!scan.running) {
          clearInterval(poll);
          await refreshShell();
          if (window.location.pathname === '/') render();
        }
      } catch {
        clearInterval(poll);
      }
    }, 2000);
  }
}

boot();
