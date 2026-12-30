import assert from 'node:assert/strict';
import test from 'node:test';

import { gainOf, inAlbumOrder } from '../public/js/loudness.js';

const track = { albumId: 1, loudness: -8, peak: 0.5, albumLoudness: -10, albumPeak: 0.8 };

test('loud songs come down to the target, off and unmeasured stay as they are', () => {
  assert.equal(gainOf(track, 'normal'), -6);
  assert.equal(gainOf(track, 'quiet'), -11);
  assert.equal(gainOf(track, 'loud'), -3);
  assert.equal(gainOf(track, 'off'), 0);
  assert.equal(gainOf({ loudness: null, peak: null }, 'normal'), 0);
  assert.equal(gainOf({}, 'normal'), 0);
});

test('a quiet song is lifted only as far as its peak allows', () => {
  assert.equal(gainOf({ loudness: -30, peak: -20 }, 'normal'), 16);
  assert.equal(gainOf({ loudness: -30, peak: -6 }, 'normal'), 5);
  assert.equal(gainOf({ loudness: -16, peak: -0.2 }, 'normal'), 0);
});

test('an album in order keeps one gain, shuffled or alone it does not', () => {
  assert.equal(gainOf(track, 'normal', true), -4);
  assert.equal(inAlbumOrder(track, [undefined, { albumId: 1 }], false), true);
  assert.equal(inAlbumOrder(track, [{ albumId: 1 }, undefined], true), false);
  assert.equal(inAlbumOrder(track, [{ albumId: 2 }, { albumId: null }], false), false);
  assert.equal(inAlbumOrder({ albumId: null }, [{ albumId: null }], false), false);
});
