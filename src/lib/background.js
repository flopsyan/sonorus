// The slow work after a scan and after a start, one thing at a time so it never fights itself for
// the disk. Everything here picks up where a restart left it.

import { measureLibrary } from './loudness.js';
import { findMarkers } from './markers.js';

let running = false;
let again = false;

export async function workInBackground() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await measureLibrary();
      await findMarkers();
    } while (again);
  } finally {
    running = false;
  }
}
