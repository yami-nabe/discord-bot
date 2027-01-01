const axios = require('axios');
const path = require('node:path');
const { animationToWebM } = require('./supaWebm');
const { mp4ToWebM } = require('./supaMp4');

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ['.gif', 'image/gif'],
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
  ['.webp', 'image/webp'], ['.heic', 'image/heic'], ['.heif', 'image/heif'],
]);

async function download(url, get) {
  const { data } = await get(url, {
    responseType: 'arraybuffer',
    maxContentLength: MAX_IMAGE_BYTES,
    maxRedirects: 0,
    timeout: 20000,
  });
  if (!data?.length || data.length > MAX_IMAGE_BYTES) throw new RangeError('Invalid media size');
  return data;
}

async function prepareMedia(data, mimeType) {
  // WebP의 VP8X 확장 헤더에 있는 애니메이션 플래그입니다.
  const animatedWebP = mimeType === 'image/webp' &&
    data.toString('latin1', 8, 16) === 'WEBPVP8X' && (data[20] & 2);
  if (mimeType === 'image/gif' || animatedWebP || mimeType === 'video/mp4') {
    const convert = mimeType === 'video/mp4' ? mp4ToWebM : animationToWebM;
    data = await convert(data, MAX_IMAGE_BYTES);
    mimeType = 'video/webm';
  }
  return { image: { mimeType, data: data.toString('base64') } };
}

async function readPersonaImage(attachments, get = axios.get) {
  if (!attachments?.size) return {};
  if (attachments.size > 1) return { error: '이미지는 한 번에 1장만 첨부할 수 있습니다.' };

  const [file] = attachments.values();
  let mimeType = file.contentType?.split(';')[0].trim().toLowerCase();
  if (!mimeType || mimeType === 'application/octet-stream') {
    mimeType = IMAGE_TYPES.get(path.extname(file.name || '').toLowerCase());
  }
  if (![...IMAGE_TYPES.values()].includes(mimeType)) {
    return { error: 'JPG, PNG, GIF, WebP, HEIC, HEIF 이미지 파일만 첨부할 수 있습니다.' };
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return { error: '이미지 크기는 50MB 이하여야 합니다.' };
  }

  let data;
  try {
    data = await download(file.url, get);
  } catch {
    return { error: '이미지를 읽지 못했습니다. 다시 첨부해 주세요.' };
  }
  try {
    return await prepareMedia(data, mimeType);
  } catch (error) {
    console.error('[WebM] 변환 실패:', error.code || error.name);
    return { error: 'WebM 변환에 실패했습니다. 파일이 손상되었거나 너무 큰지 확인해 주세요.' };
  }
}

// 본문의 URL은 다운로드하지 않습니다. Discord가 만든 임베드의 미디어만 허용합니다.
function trustedMediaURL(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const discord = /^(?:cdn\.discordapp\.com|(?:media|images-ext-\d+)\.discordapp\.net)$/;
    const provider = /(?:^|\.)(?:klipy\.com|klipy\.co|tenor\.com|giphy\.com)$/;
    return discord.test(url.hostname) || provider.test(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

function embedURLs(embed) {
  // 일반 웹 문서의 사이트 아이콘만 있는 경우에는 텍스트 요청으로 둡니다.
  if (['article', 'link'].includes(embed.type) && !embed.video && !embed.image &&
      !trustedMediaURL(embed.url)) return [];
  // gifv는 보통 video에 MP4가, thumbnail에 정지 이미지가 들어 있습니다.
  const assets = [embed.video, embed.image, embed.thumbnail];
  return [...new Set(assets.flatMap(asset => [
    trustedMediaURL(asset?.proxyURL ?? asset?.proxy_url), trustedMediaURL(asset?.url),
  ]).filter(Boolean))];
}

// Discord 프록시의 URL 확장자와 실제 응답 형식이 다를 수 있습니다.
function mediaType(data) {
  const tag = (offset, length) => data.toString('latin1', offset, offset + length);
  if (/^GIF8[79]a$/.test(tag(0, 6))) return 'image/gif';
  if (tag(0, 4) === 'RIFF' && tag(8, 4) === 'WEBP') return 'image/webp';
  if (tag(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (tag(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (tag(0, 4) === '\x1a\x45\xdf\xa3' && data.subarray(0, 64).includes('webm')) return 'video/webm';
  if (tag(4, 4) === 'ftyp' && /^(isom|iso\d|mp4[12]|avc1|M4V |dash)$/.test(tag(8, 4))) return 'video/mp4';
  return null;
}

function waitForEmbeds(message) {
  if (message.embeds?.length || !message.client || !/https?:\/\//i.test(message.content)) {
    return message.embeds || [];
  }
  // 링크 미리보기는 messageCreate 이후 messageUpdate로 도착할 수 있습니다.
  return new Promise(resolve => {
    const original = message.content;
    const finish = embeds => {
      clearTimeout(timer);
      message.client.off('messageUpdate', onUpdate);
      resolve(embeds);
    };
    function onUpdate(_, updated) {
      if (updated.id !== message.id) return;
      if (updated.content !== original) return finish([]);
      if (updated.embeds?.length) finish(updated.embeds);
    }
    const timer = setTimeout(() => finish([]), 3000);
    message.client.on('messageUpdate', onUpdate);
  });
}

async function readPersonaMedia(message, get = axios.get) {
  if (message.attachments?.size) return readPersonaImage(message.attachments, get);
  const embeds = await waitForEmbeds(message);
  const urls = embeds.map(embedURLs).find(list => list.length);
  if (!urls) return {};
  for (const url of urls) {
    try {
      const data = await download(url, get);
      const type = mediaType(data);
      if (type) return await prepareMedia(data, type);
    } catch {
      // 서명된 URL이나 다운로드 오류 본문은 기록하지 않고 다음 후보를 시도합니다.
    }
  }
  return { error: '링크 미리보기를 읽지 못했습니다. 이미지나 움짤을 직접 첨부해 주세요.' };
}

module.exports = { readPersonaImage, readPersonaMedia };
