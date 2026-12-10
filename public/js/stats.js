// The statistics page: sections by medium on the left, one section on the right. A list is
// endless (pages of 50) and opens a panel with one row's own history. The media choice only
// counts in the overview and the habits; every list is one medium.

import { api, errorText } from './api.js';
import { icon } from './icons.js';
import * as fmt from './format.js';
import { esc, art, coverMosaic, toast } from './ui.js';
import { readoutCell } from './views.js';

const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
const MONTHS_LONG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const WEEKDAYS_ADV = ['montags', 'dienstags', 'mittwochs', 'donnerstags', 'freitags', 'samstags', 'sonntags'];
const WEEKDAYS_LONG = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];

const pad2 = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

// "2026-07-25" -> "25.07.2026", cut from the string so no timezone can move it.
const dayLabel = (key) => `${key.slice(8, 10)}.${key.slice(5, 7)}.${key.slice(0, 4)}`;

// `new Date('2026-07-25')` is UTC midnight and lands on the 24th west of Greenwich.
function keyDate(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

// A server timestamp is already local time: "27. Juli 2026", read from the parts.
const longDate = (stamp) => {
  const d = keyDate(String(stamp).slice(0, 10));
  return `${d.getDate()}. ${MONTHS_LONG[d.getMonth()]} ${d.getFullYear()}`;
};
const clockTime = (stamp) => String(stamp).slice(11, 16);

function isoWeek(day) {
  const d = new Date(`${day}T00:00:00Z`);
  const thursday = new Date(d);
  thursday.setUTCDate(d.getUTCDate() + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  return String(1 + Math.round((thursday - firstThursday) / (7 * 86400000)));
}

const monthTitle = (key) => `${MONTHS_LONG[keyDate(key).getMonth()]} ${keyDate(key).getFullYear()}`;

// `slots` lists every bar of a period: the server returns only what was played, and a silent
// Tuesday is a real zero.
const RANGES = {
  day: {
    label: 'Tage',
    title: (key) =>
      keyDate(key).toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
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
      return `KW ${isoWeek(key)}, ${dayLabel(key).slice(0, 6)} bis ${dayLabel(isoDay(end))}`;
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
    title: monthTitle,
    step: (key, by) => {
      const d = keyDate(key);
      d.setMonth(d.getMonth() + by);
      return isoDay(d).slice(0, 7);
    },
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
    step: null,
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

function series(range, key, rows) {
  const spec = RANGES[range];
  const found = new Map(rows.map((r) => [r.key, r]));
  return spec.slots(key, rows).map((slot) => {
    const row = found.get(slot) || { plays: 0, seconds: 0 };
    return { label: spec.slotLabel(slot), title: spec.slotTitle(slot), plays: row.plays, seconds: row.seconds };
  });
}

// From this many bars on the columns narrow and the labels may wrap, rather than scroll.
const DENSE_FROM = 14;

// Both numbers stand at the bar: a value you only see on hover is a value you do not see.
function chart(rows, empty = 'In diesem Zeitraum lief nichts.') {
  if (!rows.some((r) => r.seconds)) return `<div class="empty small"><p>${esc(empty)}</p></div>`;
  const peak = Math.max(...rows.map((r) => r.seconds), 1);
  return `<div class="chart${rows.length >= DENSE_FROM ? ' dense' : ''}">${rows
    .map(
      (r) => `<div class="chart-col${r.seconds ? '' : ' quiet'}" title="${esc(r.title)}: ${esc(fmt.durationLong(r.seconds))}${r.plays ? ` · ${fmt.plural(r.plays, 'Wiedergabe', 'Wiedergaben')}` : ''}">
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

// Sizes are data, not markup: the CSP forbids inline styles, so they go in through the CSSOM.
function applyBars(root) {
  root.querySelectorAll('[data-bar]').forEach((bar) => {
    const percent = `${bar.dataset.bar}%`;
    if (bar.closest('.top-meter, .st-hbar')) bar.style.width = percent;
    else bar.style.height = percent;
  });
  root.querySelectorAll('[data-heat]').forEach((cell) => cell.style.setProperty('--heat', cell.dataset.heat));
  root.querySelectorAll('[data-col]').forEach((cell) => {
    cell.style.gridColumnStart = cell.dataset.col;
  });
}

// --- What the page is made of -----------------------------------------------

const LISTS = {
  tracks: { title: 'Songs', one: 'Song', many: 'Songs', word: 'Song' },
  artists: { title: 'Interpreten', one: 'Interpret', many: 'Interpreten', word: 'Interpret', round: true },
  albums: { title: 'Alben', one: 'Album', many: 'Alben', word: 'Album' },
  genres: { title: 'Genres', one: 'Genre', many: 'Genres', word: 'Genre' },
  podcasts: { title: 'Podcasts', one: 'Podcast', many: 'Podcasts', word: 'Podcast' },
  books: { title: 'Hörbücher', one: 'Hörbuch', many: 'Hörbücher', word: 'Hörbuch' },
  dramas: { title: 'Hörspiele', one: 'Hörspiel', many: 'Hörspiele', word: 'Hörspiel' },
  movies: { title: 'Filme', one: 'Film', many: 'Filme', word: 'Film' },
  shows: { title: 'Serien', one: 'Serie', many: 'Serien', word: 'Serie' },
};

const OTHER = { '': 'Überblick', decades: 'Jahrzehnte', habits: 'Gewohnheiten', library: 'Bibliothek' };

const NAV = [
  { items: [''] },
  { label: 'Musik', items: ['tracks', 'artists', 'albums', 'genres', 'decades'] },
  { label: 'Gesprochenes', items: ['podcasts', 'books', 'dramas'] },
  { label: 'Videos', items: ['movies', 'shows'] },
  { label: 'Mehr', items: ['habits', 'library'] },
];

const titleOf = (section) => LISTS[section]?.title ?? OTHER[section];

// The media choice only means something where all media meet.
const USES_MEDIA = new Set(['', 'habits']);

const MEDIA = [
  ['music', 'Musik'],
  ['spoken', 'Gesprochenes'],
  ['video', 'Videos'],
];
function mediaOf(pref) {
  const picked = String(pref || '').split(',').filter((m) => MEDIA.some(([k]) => k === m));
  return picked.length ? picked : MEDIA.map(([k]) => k);
}

const subOf = {
  artists: (r) => fmt.plural(r.tracks || 0, 'Song', 'Songs'),
  genres: (r) => fmt.plural(r.artists || 0, 'Interpret', 'Interpreten'),
  podcasts: (r) => fmt.plural(r.episodes || 0, 'Folge', 'Folgen'),
  shows: (r) => fmt.plural(r.episodes || 0, 'Folge', 'Folgen'),
  movies: () => 'Film',
};
const sub = (list, r) => (subOf[list] ? subOf[list](r) : r.sub || '');

const hrefOf = {
  tracks: (i) => (i.albumId ? `/albums/${i.albumId}` : i.artistId ? `/artists/${i.artistId}` : ''),
  artists: (i) => `/artists/${i.id}`,
  albums: (i) => `/albums/${i.id}`,
  genres: (i) => `/genres/${i.id}`,
  podcasts: (i) => `/podcasts/${i.id}`,
  books: (i) => `/audiobooks/books/${i.id}`,
  dramas: (i) => `/audiodramas/books/${i.id}`,
  movies: (i) => `/movies/${i.id}`,
  shows: (i) => `/shows/${i.id}`,
};
const linkLabel = {
  tracks: (i) => (i.albumId ? 'Zum Album' : 'Zum Interpreten'),
  artists: () => 'Zum Interpreten',
  albums: () => 'Zum Album',
  genres: () => 'Zum Genre',
  podcasts: () => 'Zum Podcast',
  books: () => 'Zum Hörbuch',
  dramas: () => 'Zum Hörspiel',
  movies: () => 'Zum Film',
  shows: () => 'Zur Serie',
};
// The play hooks app.js already answers; the rest has its own page to start from.
const playAttr = {
  tracks: (i) => `data-play-track="${i.id}"`,
  albums: (i) => `data-play-album="${i.id}"`,
  genres: (i) => `data-play-genre="${i.id}"`,
};

function artOf(list, r, label) {
  if (r.covers?.length) return coverMosaic(r.covers, label);
  return art(r.cover, label);
}

// --- State that lives while the page does -------------------------------------

// The period is kept between sections but not beyond the page: a saved day would be yesterday
// tomorrow. Answers are kept for a minute, so stepping back and forth does not count again.
const state = { period: null, section: null, selected: null };
const cache = new Map();
const CACHE_MS = 60000;

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = await load();
  cache.set(key, { at: Date.now(), data });
  return data;
}

const PAGE = 50;

// --- Sections ---------------------------------------------------------------------

function head(section, period, media) {
  const spec = RANGES[period.range];
  const key = period.key;
  const arrow = (dir, label, name, off) =>
    `<button type="button" class="icon-btn" data-period="${spec.step ? spec.step(key, dir) : ''}" aria-label="${label}"${off ? ' disabled' : ''}>${icon(name)}</button>`;
  const nav = spec.step
    ? `<div class="period-nav st-period">
        ${arrow(-1, 'Früherer Zeitraum', 'chevron-left', !period.first || key <= period.first)}
        <span class="period-title">${esc(spec.title(key))}</span>
        ${arrow(1, 'Späterer Zeitraum', 'chevron-right', key >= period.current)}
      </div>`
    : `<div class="period-nav st-period"><span class="period-title">${esc(spec.title(key))}</span></div>`;
  const chips = USES_MEDIA.has(section)
    ? `<div class="st-media" role="group" aria-label="Zählt mit">${MEDIA.map(
        ([k, label]) =>
          `<button type="button" class="chip${media.includes(k) ? ' active' : ''}" data-media="${k}" aria-pressed="${media.includes(k)}">${
            media.includes(k) ? icon('check', 13) : ''
          }${label}</button>`
      ).join('')}</div>`
    : '';
  return `<div class="st-head">
      <div>
        <span class="rack-label">Statistik</span>
        <h1>${esc(titleOf(section))}</h1>
      </div>
      <div class="st-controls">
        ${chips}
        <div class="seg-switch" role="group" aria-label="Zeitraum">${RANGE_ORDER.map(
          (r) => `<button type="button" data-range="${r}"${r === period.range ? ' class="active"' : ''}>${RANGES[r].label}</button>`
        ).join('')}</div>
        ${nav}
      </div>
    </div>`;
}

function navHtml(section, lists) {
  return `<nav class="st-nav" aria-label="Bereiche der Statistik">${NAV.map(
    (group) => `<div class="st-nav-group">
        ${group.label ? `<span class="rack-label">${group.label}</span>` : ''}
        ${group.items
          .map((key) => {
            const count = LISTS[key] ? lists?.[key] ?? 0 : null;
            return `<a class="st-nav-link${key === section ? ' active' : ''}${count === 0 ? ' quiet' : ''}" href="/stats${key ? `/${key}` : ''}" data-link${
              key === section ? ' aria-current="page"' : ''
            }>
                <span>${esc(titleOf(key))}</span>${count !== null ? `<span class="num">${fmt.number(count)}</span>` : ''}
              </a>`;
          })
          .join('')}
      </div>`
  ).join('')}</nav>`;
}

const KIND_LABELS = { music: 'Musik', podcast: 'Podcasts', book: 'Hörbücher', drama: 'Hörspiele', movie: 'Filme', show: 'Serien' };

function kindPanel(kinds) {
  const total = Object.values(kinds).reduce((s, k) => s + k.seconds, 0);
  const row = (key) => {
    const value = kinds[key];
    const share = total ? Math.round((value.seconds / total) * 100) : 0;
    return `<div class="kind-row${value.seconds ? '' : ' quiet'}">
        <span class="kind-name">${KIND_LABELS[key]}</span>
        <span class="top-meter"><span class="chart-bar" data-bar="${share}"></span></span>
        <span class="kind-share num">${share} %</span>
        <span class="top-count num">${fmt.number(value.plays)}×</span>
        <span class="kind-time num">${esc(fmt.durationRack(value.seconds))}</span>
      </div>`;
  };
  return `<section class="panel">
      <h2>Nach Medium</h2>
      <p class="panel-hint">Alles, was in diesem Zeitraum lief, unabhängig von der Auswahl oben.</p>
      <div class="kind-list">${Object.keys(KIND_LABELS).map(row).join('')}</div>
    </section>`;
}

function leaderCard(list, page) {
  const r = page?.items?.[0];
  if (!r) return '';
  return `<a class="st-leader" href="/stats/${list}" data-link>
      <span class="st-leader-art${LISTS[list].round ? ' round' : ''}">${artOf(list, r, r.title)}</span>
      <span class="st-leader-text">
        <span class="rack-label">${LISTS[list].word}</span>
        <span class="st-leader-title">${esc(r.title)}</span>
        <span class="st-leader-sub num">${esc(fmt.durationRack(r.seconds))}</span>
      </span>
    </a>`;
}

async function overviewSection(q, media, overview) {
  const music = media.includes('music');
  const leaders = music
    ? await Promise.all(['tracks', 'artists', 'albums'].map((l) => cached(`top/${l}/${q.range}/${q.period}/1`, () => api.statsTop(l, { ...q, limit: 1 }))))
    : [];
  const t = overview.totals;
  const life = overview.lifetime;
  // With music the counts take the first row and the wide values the second, like the home page.
  const readout = music
    ? `<div class="readout split st-readout">
        ${readoutCell('Wiedergaben', fmt.number(t.plays))}
        ${readoutCell('Hörtage', fmt.number(t.activeDays))}
        ${readoutCell('Songs', fmt.number(t.tracks))}
        ${readoutCell('Interpreten', fmt.number(t.artists))}
        ${readoutCell('Alben', fmt.number(t.albums))}
        ${readoutCell('Spielzeit', fmt.durationRack(t.seconds), { accent: true, span: 5 })}
        ${readoutCell('Neu entdeckt', fmt.plural(t.discovered, 'Song', 'Songs'), { span: 5 })}
      </div>`
    : `<div class="readout st-readout">
        ${readoutCell('Spielzeit', fmt.durationRack(t.seconds), { accent: true })}
        ${readoutCell('Wiedergaben', fmt.number(t.plays))}
        ${readoutCell('Hörtage', fmt.number(t.activeDays))}
      </div>`;
  return `${readout}
    ${leaders.some((p) => p.items.length) ? `<div class="st-leaders">${['tracks', 'artists', 'albums'].map((l, i) => leaderCard(l, leaders[i])).join('')}</div>` : ''}
    <section class="panel">
      <h2>Verlauf</h2>
      <div class="mt-lg">${chart(series(overview.period.range, overview.period.key, overview.chart))}</div>
    </section>
    ${kindPanel(overview.kinds)}
    ${
      life.plays
        ? `<section class="panel">
        <h2>Durchschnitt</h2>
        <p class="panel-hint">Seit dem ersten Anhören am ${esc(longDate(overview.period.firstPlay))}, für deine Auswahl.</p>
        <div class="readout">
          ${readoutCell('Pro Tag', fmt.durationRack(life.average.day))}
          ${readoutCell('Pro Hörtag', fmt.durationRack(life.average.activeDay))}
          ${readoutCell('Pro Wiedergabe', `${fmt.duration(life.average.play)} Min.`)}
          ${readoutCell('Wiedergaben pro Tag', fmt.number(Math.round(life.average.playsPerDay * 10) / 10))}
          ${life.bestDay ? readoutCell('Bester Tag', fmt.durationRack(life.bestDay.seconds), { sub: dayLabel(life.bestDay.day) }) : ''}
        </div>
      </section>`
        : ''
    }`;
}

function rowHtml(list, r, peak) {
  return `<button type="button" class="st-row" data-item="${r.id}">
      <span class="top-rank num">${r.rank}</span>
      <span class="top-art${LISTS[list].round ? ' round' : ''}">${artOf(list, r, r.title)}</span>
      <span class="top-text">
        <span class="top-title" data-clip>${esc(r.title)}</span>
        <span class="top-sub">${esc(sub(list, r))}</span>
      </span>
      <span class="top-meter"><span class="chart-bar" data-bar="${Math.round((r.seconds / peak) * 100)}"></span></span>
      <span class="top-count num">${fmt.number(r.plays)}×</span>
      <span class="top-time num">${esc(fmt.durationRack(r.seconds))}</span>
    </button>`;
}

function listSection(list, page) {
  if (!page.items.length) {
    return `<div class="empty"><h3>Nichts gehört</h3><p>In diesem Zeitraum lief hier nichts.</p></div>`;
  }
  const peak = Math.max(page.items[0].seconds, 1);
  const spec = LISTS[list];
  return `<div class="st-split">
      <section class="st-list" data-list="${list}" data-peak="${peak}">
        <div class="st-list-head"><span class="num">${fmt.plural(page.total, spec.one, spec.many)}</span><span>nach Spielzeit</span></div>
        <div class="st-rows">${page.items.map((r) => rowHtml(list, r, peak)).join('')}</div>
        <div class="st-more" aria-live="polite">${page.items.length < page.total ? '<span class="rack-label">Lädt weitere</span>' : ''}</div>
      </section>
      <div class="st-scrim" data-close-detail></div>
      <aside class="st-detail" aria-label="Einzelheiten" aria-live="polite">
        <p class="st-detail-empty">Wähle links einen Eintrag.</p>
      </aside>
    </div>`;
}

function detailHtml(list, d) {
  const i = d.item;
  const spec = LISTS[list];
  const p = d.inPeriod;
  const boxes = p
    ? `<div class="st-boxes">
        <div><span class="rack-label">Platz</span><span class="num accent">${p.rank}</span></div>
        <div><span class="rack-label">Zeit</span><span class="num">${esc(fmt.durationRack(p.seconds))}</span></div>
        <div><span class="rack-label">Gehört</span><span class="num">${fmt.number(p.plays)}×</span></div>
      </div>`
    : '<p class="panel-hint">In diesem Zeitraum nicht gehört.</p>';
  const peak = Math.max(...d.weeks.map((w) => w.seconds), 1);
  const weeks = d.weeks
    .map(
      (w) =>
        `<span class="st-week${w.seconds ? '' : ' quiet'}" title="KW ${isoWeek(w.key)}: ${esc(fmt.durationLong(w.seconds))}"><span class="chart-bar" data-bar="${Math.max(3, Math.round((w.seconds / peak) * 100))}"></span></span>`
    )
    .join('');
  const months = d.months
    .map((m) => {
      const [y, mo] = m.key.split('-');
      return `<div class="st-month${m.rank === 1 ? ' top' : ''}" title="${MONTHS_LONG[Number(mo) - 1]} ${y}: ${esc(fmt.durationLong(m.seconds))}">
          <span>${MONTHS[Number(mo) - 1]}${y !== String(new Date().getFullYear()) ? ` ${y.slice(2)}` : ''}</span>
          <span class="num">${m.rank ? `${m.rank}.` : '-'}</span>
        </div>`;
    })
    .join('');
  const habit = d.habit.weekday !== null ? `${WEEKDAYS_ADV[d.habit.weekday]}, ${d.habit.hour} Uhr` : '';
  const href = hrefOf[list](i);
  const play = playAttr[list] ? playAttr[list](i) : '';
  return `<div class="st-detail-head">
      <span class="st-detail-art${spec.round ? ' round' : ''}">${artOf(list, i, i.title)}</span>
      <div class="st-detail-title">
        <span class="rack-label">${spec.word}</span>
        <h2>${esc(i.title)}</h2>
        ${sub(list, i) && !subOf[list] ? `<span class="st-detail-sub">${esc(i.sub)}</span>` : ''}
      </div>
      <button type="button" class="icon-btn st-detail-close" data-close-detail aria-label="Schließen">${icon('x')}</button>
    </div>
    ${boxes}
    <div class="st-block">
      <h3>Pro Woche seit dem ersten Mal</h3>
      <div class="st-weeks">${weeks}</div>
    </div>
    <div class="st-block">
      <h3>Platz je Monat</h3>
      <div class="st-months">${months}</div>
    </div>
    <dl class="st-kv">
      <div><dt>Insgesamt</dt><dd class="num">${esc(fmt.durationRack(d.total.seconds))}, ${fmt.number(d.total.plays)}×</dd></div>
      <div><dt>Zuerst gehört</dt><dd>${esc(longDate(d.total.firstPlay))}</dd></div>
      <div><dt>Zuletzt gehört</dt><dd>${esc(longDate(d.total.lastPlay))}, ${esc(clockTime(d.total.lastPlay))}</dd></div>
      ${habit ? `<div><dt>Meist gehört</dt><dd>${esc(habit)}</dd></div>` : ''}
      <div><dt>Übersprungen</dt><dd class="num">${fmt.number(d.total.skips)} von ${fmt.number(d.total.starts)}</dd></div>
    </dl>
    <div class="st-actions">
      ${play ? `<button type="button" class="btn btn-primary" ${play}>${icon('play', 15)} Abspielen</button>` : ''}
      ${href ? `<a class="btn btn-ghost" href="${href}" data-link>${linkLabel[list](i)}</a>` : ''}
    </div>`;
}

function decadesSection(data) {
  const total = data.decades.reduce((s, d) => s + d.seconds, 0);
  if (!total) return '<div class="empty"><h3>Nichts gehört</h3><p>In diesem Zeitraum lief keine Musik.</p></div>';
  const rows = data.decades.map((d) => ({
    label: d.decade === null ? 'ohne' : `${String(d.decade).slice(2)}er`,
    title: d.decade === null ? 'Ohne Jahr' : `${d.decade}er`,
    plays: d.plays,
    seconds: d.seconds,
  }));
  const listRows = data.decades
    .map((d) => {
      const share = Math.round((d.seconds / total) * 100);
      return `<div class="kind-row">
          <span class="kind-name">${d.decade === null ? 'Ohne Jahr' : `${d.decade}er`}</span>
          <span class="top-meter"><span class="chart-bar" data-bar="${share}"></span></span>
          <span class="kind-share num">${share} %</span>
          <span class="top-count num">${fmt.number(d.plays)}×</span>
          <span class="kind-time num">${esc(fmt.durationRack(d.seconds))}</span>
        </div>`;
    })
    .join('');
  return `<section class="panel">
      <h2>Aus welcher Zeit deine Musik stammt</h2>
      <p class="panel-hint">Nach dem Jahr des Albums, sonst des Songs.</p>
      <div class="mt-lg">${chart(rows)}</div>
    </section>
    <section class="panel"><div class="kind-list">${listRows}</div></section>`;
}

// One cell per day; `--heat` carries the share of the busiest day.
function heatCell(day, seconds, peak, label) {
  const heat = seconds ? (0.15 + 0.85 * (seconds / peak)).toFixed(2) : 0;
  return `<span class="st-heat${seconds ? '' : ' none'}${heat > 0.6 ? ' hot' : ''}" data-heat="${heat}" title="${dayLabel(day)}: ${esc(fmt.durationLong(seconds))}">${label}</span>`;
}

function calendar(period, days) {
  const byDay = new Map(days.map((d) => [d.day, d.seconds]));
  const peak = Math.max(...days.map((d) => d.seconds), 1);
  const head = WEEKDAYS.map((w) => `<span class="st-cal-wd">${w}</span>`).join('');
  if (period.range === 'month' || period.range === 'week') {
    const slots = RANGES[period.range].slots(period.key);
    const cells = slots.map((day, i) => {
      const cell = heatCell(day, byDay.get(day) || 0, peak, Number(day.slice(8)));
      // The first day starts in its own weekday's column; the rest follow.
      return i === 0 ? cell.replace('<span class="st-heat', `<span data-col="${((keyDate(day).getDay() + 6) % 7) + 1}" class="st-heat`) : cell;
    });
    return `<div class="st-cal">${head}${cells.join('')}</div>`;
  }
  if (period.range === 'day') return '';
  // A year or everything: one strip of weeks per year, Monday on top.
  const years = period.range === 'year' ? [Number(period.key)] : [];
  if (period.range === 'all' && days.length) {
    for (let y = Number(days[0].day.slice(0, 4)); y <= new Date().getFullYear(); y += 1) years.push(y);
  }
  return years
    .map((y) => {
      const start = new Date(y, 0, 1);
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      const cells = [];
      const labels = [];
      for (let d = new Date(start), i = 0; d.getFullYear() <= y; d.setDate(d.getDate() + 1), i += 1) {
        const key = isoDay(d);
        if (d.getDate() === 1 && d.getFullYear() === y) labels.push(`<span data-col="${Math.floor(i / 7) + 1}">${MONTHS[d.getMonth()]}</span>`);
        cells.push(d.getFullYear() === y ? heatCell(key, byDay.get(key) || 0, peak, '') : '<span class="st-heat out"></span>');
      }
      return `<div class="st-year">
          ${years.length > 1 ? `<span class="rack-label">${y}</span>` : ''}
          <div class="st-year-scroll">
            <div class="st-year-months">${labels.join('')}</div>
            <div class="st-year-grid">${cells.join('')}</div>
          </div>
        </div>`;
    })
    .join('');
}

function hbars(values, labels, formatter) {
  const peak = Math.max(...values, 1);
  return `<div class="st-hbars">${values
    .map(
      (v, i) => `<div class="st-hbar-row">
          <span class="num">${labels[i]}</span>
          <span class="st-hbar"><span class="chart-bar" data-bar="${Math.round((v / peak) * 100)}"></span></span>
          <span class="num">${esc(formatter(v))}</span>
        </div>`
    )
    .join('')}</div>`;
}

function habitsSection(h) {
  const r = h.records;
  if (!r.activeDays) return '<div class="empty"><h3>Nichts gehört</h3><p>In diesem Zeitraum lief nichts von deiner Auswahl.</p></div>';
  const busiest = h.hours.indexOf(Math.max(...h.hours));
  const busiestDay = h.weekdays.indexOf(Math.max(...h.weekdays));
  const hourRows = h.hours.map((seconds, hour) => ({ label: String(hour), title: `${hour} Uhr`, plays: 0, seconds }));
  const cal = calendar(h.period, h.days);
  const streak = r.streak && r.streak.days > 1 ? `${r.streak.days} Tage am Stück` : '';
  return `${
    cal
      ? `<section class="panel">
          <div class="panel-head-row"><h2>Kalender</h2>${streak ? `<span class="st-note num">${streak}</span>` : ''}</div>
          ${cal}
        </section>`
      : ''
  }
    <section class="panel">
      <div class="panel-head-row"><h2>Tageszeit</h2><span class="st-note">vorn: ${busiest} Uhr</span></div>
      ${chart(hourRows)}
    </section>
    <div class="st-grid2">
      <section class="panel">
        <div class="panel-head-row"><h2>Wochentage</h2><span class="st-note">vorn: ${WEEKDAYS_LONG[busiestDay]}</span></div>
        ${hbars(h.weekdays, WEEKDAYS, (v) => fmt.durationRack(v))}
      </section>
      <section class="panel">
        <h2>Rekorde</h2>
        <dl class="st-kv">
          ${r.streak ? `<div><dt>Längste Serie</dt><dd class="num">${fmt.plural(r.streak.days, 'Tag', 'Tage')}</dd></div>` : ''}
          ${r.bestDay ? `<div><dt>Bester Tag</dt><dd class="num">${esc(fmt.durationRack(r.bestDay.seconds))}, ${dayLabel(r.bestDay.day)}</dd></div>` : ''}
          ${r.bestWeek ? `<div><dt>Beste Woche</dt><dd class="num">${esc(fmt.durationRack(r.bestWeek.seconds))}, KW ${isoWeek(r.bestWeek.key)}</dd></div>` : ''}
          <div><dt>Hörtage</dt><dd class="num">${fmt.number(r.activeDays)} von ${fmt.number(r.elapsedDays)}</dd></div>
          <div><dt>Pro Hörtag</dt><dd class="num">${esc(fmt.durationRack(r.perActiveDay))}</dd></div>
        </dl>
      </section>
    </div>`;
}

function librarySection(data) {
  const l = data.library;
  const c = data.coverage;
  const share = c.total ? c.heard / c.total : 0;
  const s = data.spoken;
  const spoken = [
    ['Podcasts', '/podcasts', [fmt.plural(s.podcasts.shows, 'Show', 'Shows'), fmt.plural(s.podcasts.episodes, 'Folge', 'Folgen'), `${fmt.number(s.podcasts.unplayed)} ungehört`], s.podcasts.duration],
    ['Hörbücher', '/audiobooks', [fmt.plural(s.books.books, 'Buch', 'Bücher'), fmt.plural(s.books.authors, 'Autor', 'Autoren'), `${fmt.number(s.books.open)} offen`], s.books.duration],
    ['Hörspiele', '/audiodramas', [fmt.plural(s.dramas.books, 'Hörspiel', 'Hörspiele'), fmt.plural(s.dramas.authors, 'Autor', 'Autoren'), `${fmt.number(s.dramas.open)} offen`], s.dramas.duration],
  ];
  return `<section class="panel">
      <h2>Wie viel deiner Musik lief</h2>
      <p class="panel-hint">Songs der Bibliothek, die in diesem Zeitraum mindestens einmal zählten.</p>
      <div class="st-cover">
        <span class="num accent">${esc(fmt.percent(share))}</span>
        <span class="num">${fmt.number(c.heard)} von ${fmt.number(c.total)}</span>
      </div>
      <div class="st-hbar wide"><span class="chart-bar" data-bar="${Math.round(share * 1000) / 10}"></span></div>
    </section>
    <section class="panel">
      <h2>Musik</h2>
      <div class="readout split">
        ${readoutCell('Songs', fmt.number(l.tracks))}
        ${readoutCell('Interpreten', fmt.number(l.artists))}
        ${readoutCell('Alben', fmt.number(l.albums))}
        ${readoutCell('Singles', fmt.number(l.singles))}
        ${readoutCell('Genres', fmt.number(l.genres))}
        ${readoutCell('Spielzeit', fmt.durationRack(l.duration), { accent: true, span: 10 })}
      </div>
    </section>
    <section class="panel">
      <h2>Gesprochenes</h2>
      <div class="kind-list">${spoken
        .map(
          ([label, href, parts, seconds]) => `<a class="kind-row wide" href="${href}" data-link>
            <span class="kind-text"><span class="kind-name">${label}</span><span class="kind-sub">${esc(parts.join(', '))}</span></span>
            <span class="kind-time num">${esc(fmt.durationRack(seconds))}</span>
          </a>`
        )
        .join('')}</div>
    </section>`;
}

// --- The view ------------------------------------------------------------------

async function load(section, ctx) {
  const range = RANGES[ctx.prefs.statsRange] ? ctx.prefs.statsRange : 'day';
  const media = mediaOf(ctx.prefs.statsMedia);
  const q = { range, period: range === 'all' ? '' : state.period || '' };
  const key = `${q.range}/${q.period}`;
  // The overview carries the nav's counts, so every section asks for it.
  const overview = await cached(`overview/${key}/${media}`, () => api.statsOverview({ ...q, media: media.join(',') }));
  // An answer for "now" names the period, so the next step knows where it starts from.
  q.period = overview.period.key;
  let body;
  if (section === '') body = await overviewSection(q, media, overview);
  else if (LISTS[section]) {
    const page = await api.statsTop(section, { ...q, limit: PAGE });
    body = listSection(section, page);
  } else if (section === 'decades') body = decadesSection(await cached(`decades/${key}`, () => api.statsDecades(q)));
  else if (section === 'habits') body = habitsSection(await cached(`habits/${key}/${media}`, () => api.statsHabits({ ...q, media: media.join(',') })));
  else body = librarySection(await cached(`library/${key}`, () => api.statsLibrary(q)));
  return { period: overview.period, media, overview, body };
}

const shellHtml = (section, data) => `${navHtml(section, data.overview.lists)}
    <div class="st-main">
      ${head(section, data.period, data.media)}
      <div class="st-body">${data.body}</div>
    </div>`;

export async function stats(params, ctx) {
  const section = params.section || '';
  if (state.section !== section) state.selected = null;
  state.section = section;
  const first = await load(section, ctx);

  return {
    title: section ? `${titleOf(section)} - Statistik` : 'Statistik',
    html: `<div class="st">${shellHtml(section, first)}</div>`,

    after(root, ctx2) {
      const page = root.querySelector('.st');
      const wide = window.matchMedia('(min-width: 901px)');
      let generation = 0;
      let observer = null;
      let list = null;

      const detail = () => page.querySelector('.st-detail');
      const closeDetail = () => {
        detail()?.classList.remove('open');
        page.querySelector('.st-scrim')?.classList.remove('open');
      };

      async function select(id, { open = true } = {}) {
        const box = detail();
        if (!box || !list) return;
        state.selected = id;
        page.querySelectorAll('.st-row.selected').forEach((r) => r.classList.remove('selected'));
        page.querySelector(`.st-row[data-item="${id}"]`)?.classList.add('selected');
        box.classList.add('busy');
        if (open && !wide.matches) {
          box.classList.add('open');
          page.querySelector('.st-scrim')?.classList.add('open');
        }
        const seq = generation;
        try {
          const d = await api.statsItem(list.name, id, { range: list.range, period: list.period });
          if (seq !== generation || state.selected !== id) return;
          box.innerHTML = detailHtml(list.name, d);
          applyBars(box);
          box.scrollTop = 0;
        } catch (err) {
          if (seq === generation) box.innerHTML = `<p class="panel-hint">${esc(errorText(err))}</p>`;
        } finally {
          box.classList.remove('busy');
        }
      }

      async function more() {
        if (!list || list.loading || list.done) return;
        list.loading = true;
        const seq = generation;
        try {
          const next = await api.statsTop(list.name, { range: list.range, period: list.period, offset: list.count, limit: PAGE });
          if (seq !== generation) return;
          const rows = page.querySelector('.st-rows');
          const holder = document.createElement('div');
          holder.innerHTML = next.items.map((r) => rowHtml(list.name, r, list.peak)).join('');
          applyBars(holder);
          rows.append(...holder.children);
          list.count += next.items.length;
          list.done = !next.items.length || list.count >= next.total;
          if (list.done) page.querySelector('.st-more').innerHTML = '';
        } catch (err) {
          toast(errorText(err), 'err');
          list.done = true;
        } finally {
          list.loading = false;
        }
      }

      // Everything that has to be wired again after the section was drawn anew.
      function wire(data) {
        applyBars(page);
        observer?.disconnect();
        list = null;
        const section = page.querySelector('.st-list');
        if (!section) return;
        list = {
          name: section.dataset.list,
          range: data.period.range,
          period: data.period.key,
          peak: Number(section.dataset.peak),
          count: section.querySelectorAll('.st-row').length,
          total: null,
          loading: false,
          done: !page.querySelector('.st-more').textContent.trim(),
        };
        // A sentinel past the last row asks for the next page before the end is reached.
        observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && more(), { rootMargin: '600px 0px' });
        observer.observe(page.querySelector('.st-more'));
        const keep = state.selected && page.querySelector(`.st-row[data-item="${state.selected}"]`);
        if (keep) select(state.selected, { open: false });
        else if (wide.matches) select(Number(page.querySelector('.st-row').dataset.item), { open: false });
      }

      async function redraw(change) {
        generation += 1;
        const seq = generation;
        page.classList.add('busy');
        try {
          change?.before?.();
          const data = await load(section, ctx2);
          if (seq !== generation) return;
          change?.after?.();
          page.innerHTML = shellHtml(section, data);
          wire(data);
        } catch (err) {
          change?.undo?.();
          toast(errorText(err), 'err');
        } finally {
          if (seq === generation) page.classList.remove('busy');
        }
      }

      page.addEventListener('click', (e) => {
        const width = e.target.closest('[data-range]');
        if (width) {
          const before = ctx2.prefs.statsRange;
          const next = width.dataset.range;
          // Remembered once the width really answered, so a failed request cannot leave the
          // page opening on a width it never showed.
          redraw({
            before: () => {
              ctx2.prefs.statsRange = next;
              state.period = null;
            },
            after: () => ctx2.setPref('statsRange', next),
            undo: () => {
              ctx2.prefs.statsRange = before;
            },
          });
          return;
        }
        const step = e.target.closest('[data-period]');
        if (step && !step.disabled) {
          const before = state.period;
          redraw({ before: () => { state.period = step.dataset.period; }, undo: () => { state.period = before; } });
          return;
        }
        const chip = e.target.closest('[data-media]');
        if (chip) {
          const current = mediaOf(ctx2.prefs.statsMedia);
          const on = current.includes(chip.dataset.media);
          // At least one stays on: counting nothing is not a choice.
          if (on && current.length === 1) return;
          const next = on ? current.filter((m) => m !== chip.dataset.media) : MEDIA.map(([k]) => k).filter((k) => k === chip.dataset.media || current.includes(k));
          const before = ctx2.prefs.statsMedia;
          redraw({
            before: () => { ctx2.prefs.statsMedia = next.join(','); },
            after: () => ctx2.setPref('statsMedia', next.join(',')),
            undo: () => { ctx2.prefs.statsMedia = before; },
          });
          return;
        }
        const row = e.target.closest('.st-row');
        if (row) {
          select(Number(row.dataset.item));
          return;
        }
        if (e.target.closest('[data-close-detail]')) closeDetail();
      });

      const onKey = (e) => {
        if (e.key === 'Escape' && detail()?.classList.contains('open')) closeDetail();
      };
      document.addEventListener('keydown', onKey);
      wire(first);

      return () => {
        observer?.disconnect();
        document.removeEventListener('keydown', onKey);
        // Leaving the statistics: the next visit starts at "now" and counts afresh.
        if (!window.location.pathname.startsWith('/stats')) {
          state.period = null;
          state.selected = null;
          state.section = null;
          cache.clear();
        }
      };
    },
  };
}
