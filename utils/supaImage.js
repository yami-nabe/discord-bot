const axios = require('axios');
const path = require('node:path');

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
  ['.webp', 'image/webp'], ['.heic', 'image/heic'], ['.heif', 'image/heif'],
]);

// 디스코드 첨부파일만 메모리에서 읽고, URL과 파일명은 Gemini에 보내지 않습니다.
async function readPersonaImage(attachments, get = axios.get) {
  if (!attachments?.size) return {};
  if (attachments.size > 1) return { error: '이미지는 한 번에 1장만 첨부할 수 있습니다.' };

  const [file] = attachments.values();
  let mimeType = file.contentType?.split(';')[0].trim().toLowerCase();
  if (!mimeType || mimeType === 'application/octet-stream') {
    mimeType = IMAGE_TYPES.get(path.extname(file.name || '').toLowerCase());
  }
  if (![...IMAGE_TYPES.values()].includes(mimeType)) {
    return { error: 'JPG, PNG, WebP, HEIC, HEIF 이미지 파일만 첨부할 수 있습니다.' };
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return { error: '이미지 크기는 50MB 이하여야 합니다.' };
  }

  try {
    const { data } = await get(file.url, {
      responseType: 'arraybuffer',
      maxContentLength: MAX_IMAGE_BYTES,
      maxRedirects: 0,
      timeout: 20000,
    });
    if (data.length) return { image: { mimeType, data: data.toString('base64') } };
  } catch {
    // 다운로드 오류 객체에는 서명된 첨부파일 URL이 포함될 수 있습니다.
  }
  return { error: '이미지를 읽지 못했습니다. 다시 첨부해 주세요.' };
}

module.exports = { readPersonaImage };
