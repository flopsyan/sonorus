// A throwaway library for the tests: real FLAC files made by ffmpeg, a database of its own.
// Import this before anything from src/, which reads its folders from the environment once.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonorus-test-'));
const roots = {
  MUSIC_DIR: 'music', PODCAST_DIR: 'podcasts', AUDIOBOOK_DIR: 'audiobooks',
  AUDIODRAMA_DIR: 'audiodramas', EBOOK_DIR: 'ebooks', VIDEO_DIR: 'videos',
  DATA_DIR: 'data', TRANSCODE_DIR: 'transcodes',
};
for (const [name, folder] of Object.entries(roots)) {
  process.env[name] = path.join(dir, folder);
  fs.mkdirSync(process.env[name], { recursive: true });
}
delete process.env.TMDB_API_KEY;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

export const at = (file) => path.join(dir, file);

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args]);

/** A few seconds of a tone: the frequency is what makes one song differ from another. */
export function song(file, { tone = 440, volume = 0.25, seconds = 3, title = '' } = {}) {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  ffmpeg(
    '-f', 'lavfi', '-i', `sine=frequency=${tone}:duration=${seconds}`,
    '-af', `volume=${volume}`, '-metadata', `TITLE=${title}`, at(file)
  );
}

/** New tags, same sound. */
export function retag(file, title) {
  const temp = at(`retag${path.extname(file)}`);
  ffmpeg('-i', at(file), '-c', 'copy', '-metadata', `TITLE=${title}`, '-metadata', `COMMENT=${'x'.repeat(5000)}`, temp);
  fs.renameSync(temp, at(file));
}

export function move(from, to) {
  fs.mkdirSync(path.dirname(at(to)), { recursive: true });
  fs.renameSync(at(from), at(to));
}

/** A second of a coloured picture with a tone, enough for a film. */
export function film(file, { tone = 440, seconds = 1 } = {}) {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  ffmpeg(
    '-f', 'lavfi', '-i', `testsrc=size=64x36:rate=5:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${tone}:duration=${seconds}`,
    '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', at(file)
  );
}
