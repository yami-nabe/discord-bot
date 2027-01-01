const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const run = promisify(execFile);

function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    return require('ffmpeg-static') || 'ffmpeg';
  } catch {
    return 'ffmpeg';
  }
}

// Some MP4s place their index at the end and require a seekable input.
async function mp4ToWebM(data, maxBytes) {
  const dir = await mkdtemp(join(tmpdir(), 'supa-video-'));
  try {
    const file = join(dir, 'input.mp4');
    await writeFile(file, data, { mode: 0o600 });
    const { stdout } = await run(ffmpegPath(), [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
      '-threads', '2', '-f', 'mov', '-i', file, '-map', '0:v:0', '-an',
      '-vf', 'scale=min(1280\\,iw):-2', '-pix_fmt', 'yuv420p',
      '-c:v', 'libvpx-vp9', '-threads', '2', '-deadline', 'realtime', '-cpu-used', '6',
      '-b:v', '0', '-crf', '32', '-f', 'webm', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: maxBytes, timeout: 30000, windowsHide: true });
    if (!stdout.length) throw new Error('Empty WebM');
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

module.exports = { mp4ToWebM };
