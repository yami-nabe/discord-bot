/** WebM uses EBML elements with variable-length sizes (all ones is reserved). */
function element(id, ...parts) {
  if (typeof parts[0] === 'number') {
    const value = parts[0];
    const bytes = Buffer.alloc(value < 256 ? 1 : value < 65536 ? 2 : 4);
    bytes.writeUIntBE(value, 0, bytes.length);
    parts = [bytes];
  }
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const width = length < 127 ? 1 : length < 16383 ? 2 : 4;
  const size = Buffer.alloc(width);
  size.writeUIntBE(2 ** (7 * width) + length, 0, width);
  return Buffer.concat([Buffer.from(id, 'hex'), size, ...parts]);
}

// A lossy WebP contains a standalone VP8 keyframe inside a RIFF chunk.
function vp8Frame(webp) {
  for (let pos = 12; pos + 8 <= webp.length;) {
    const size = webp.readUInt32LE(pos + 4);
    const end = pos + 8 + size;
    if (webp.toString('ascii', pos, pos + 4) === 'VP8 ' && end <= webp.length) {
      return webp.subarray(pos + 8, end);
    }
    pos = end + (size & 1);
  }
  throw new Error('Missing VP8 frame');
}

function webmHeader(width, height, duration) {
  const ebml = element('1a45dfa3', element('4286', 1), element('42f7', 1),
    element('42f2', 4), element('42f3', 8), element('4282', Buffer.from('webm')),
    element('4287', 2), element('4285', 2));
  const time = Buffer.alloc(8);
  time.writeDoubleBE(duration);
  const app = Buffer.from('Supa');
  const info = element('1549a966', element('2ad7b1', 1000000), element('4489', time),
    element('4d80', app), element('5741', app));
  const track = element('ae', element('d7', 1), element('73c5', 1), element('83', 1),
    element('86', Buffer.from('V_VP8')), element('e0', element('b0', width), element('ba', height)));
  // Unknown segment size lets us append clusters without copying the entire video twice.
  return [ebml, Buffer.from('1853806701ffffffffffffff', 'hex'), info, element('1654ae6b', track)];
}

const MAX_PIXELS = 40_000_000;
const MAX_FRAMES = 1500;

async function animationToWebM(data, maxBytes) {
  const sharp = require('sharp');
  const input = sharp(data, { animated: true, limitInputPixels: MAX_PIXELS });
  const { format, pages = 1, delay = [], width, height, pageHeight = height } = await input.metadata();
  if (!['gif', 'webp'].includes(format) || pages > MAX_FRAMES ||
      width * pageHeight * pages > MAX_PIXELS || height !== pageHeight * pages) {
    throw new RangeError('Invalid animation or too many decoded pixels');
  }

  // libvips composites partial frames and applies disposal before stacking them vertically.
  const rgb = await input.flatten({ background: 'white' }).toColourspace('srgb').raw().toBuffer();
  const stride = width * pageHeight * 3;
  const raw = { width, height: pageHeight, channels: 3 };
  const clusters = [];
  let timestamp = 0;
  let bytes = 0;
  for (let i = 0; i < pages; i++) {
    const pixels = rgb.subarray(i * stride, (i + 1) * stride);
    const webp = await sharp(pixels, { raw }).webp({ quality: 80, effort: 2 }).toBuffer();
    const duration = delay[i] || 100;
    // Each cluster starts at its frame's timestamp in milliseconds. Track 1, offset 0.
    const block = element('a1', Buffer.from([0x81, 0, 0, 0]), vp8Frame(webp));
    const cluster = element('1f43b675', element('e7', timestamp),
      element('a0', block, element('9b', duration)));
    bytes += cluster.length;
    if (bytes > maxBytes) throw new RangeError('WebM too large');
    clusters.push(cluster);
    timestamp += duration;
  }
  const header = webmHeader(width, pageHeight, timestamp);
  if (header.reduce((n, b) => n + b.length, bytes) > maxBytes) throw new RangeError('WebM too large');
  return Buffer.concat([...header, ...clusters]);
}

module.exports = { animationToWebM };
