// "Lautstärke anpassen": brings every song to one loudness. Per device like the quality, so
// localStorage: headphones on the train want another level than the speakers at home.

const KEY = 'sonorus-loudness';

/** Targets in LUFS, the ones Spotify uses. */
export const LEVELS = [
  { value: 'off', label: 'Aus' },
  { value: 'quiet', label: 'Leise', target: -19 },
  { value: 'normal', label: 'Normal', target: -14 },
  { value: 'loud', label: 'Laut', target: -11 },
];

const DEFAULT = 'normal';
// Room left under full scale when a song is lifted.
const CEILING = -1;

export function current() {
  try {
    const saved = localStorage.getItem(KEY);
    if (LEVELS.some((level) => level.value === saved)) return saved;
  } catch {
    // Storage disabled: the default then.
  }
  return DEFAULT;
}

export function set(value) {
  const next = LEVELS.some((level) => level.value === value) ? value : DEFAULT;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // The choice then lasts for this page and no longer.
  }
  return next;
}

/**
 * Whether the album's one gain counts: played in order, a record keeps the loud and quiet its
 * makers gave it. [near] are the tracks before and after in the play order.
 */
export function inAlbumOrder(track, near, shuffle) {
  return !shuffle && !!track.albumId && near.some((other) => other && other.albumId === track.albumId);
}

/** Decibels for one track. Lifted only as far as its peak allows, so nothing ever clips. */
export function gainOf(track, level, asAlbum = false) {
  const target = LEVELS.find((l) => l.value === level)?.target;
  const loudness = asAlbum ? track.albumLoudness : track.loudness;
  const peak = asAlbum ? track.albumPeak : track.peak;
  if (target === undefined || typeof loudness !== 'number') return 0;
  const gain = target - loudness;
  return gain > 0 ? Math.min(gain, Math.max(0, CEILING - (peak ?? 0))) : gain;
}
