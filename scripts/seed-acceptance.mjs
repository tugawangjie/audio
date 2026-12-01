import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const [directory] = process.argv.slice(2);
if (!directory || process.argv.length !== 3) {
  throw new Error('Usage: node scripts/seed-acceptance.mjs EMPTY_DATA_DIRECTORY');
}
const dataDir = resolve(directory);
mkdirSync(dataDir, { recursive: true });
if (readdirSync(dataDir).length) throw new Error('Use an empty data directory.');

const temporary = mkdtempSync(join(tmpdir(), 'audio-acceptance-'));
try {
  const tracks = Array.from({ length: 5 }, (_, index) => {
    const path = join(temporary, `tone-${index}.m4a`);
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
      `sine=frequency=${330 + 55 * index}:duration=60`, '-c:a', 'aac', '-b:a', '96k', path]);
    return path;
  });
  for (let index = 0; index < 500; index++) {
    const number = String(index + 1).padStart(3, '0');
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../server/import.mjs', import.meta.url)),
      tracks[index % tracks.length], '--title', `Test Track ${number}`,
      '--artist', `Test Artist ${index % 20 + 1}`, '--album', `Test Album ${index % 50 + 1}`,
    ], { env: { ...process.env, AUDIO_DATA_DIR: dataDir } });
  }
  console.log(`Imported 500 synthetic AAC tracks into ${dataDir}`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
