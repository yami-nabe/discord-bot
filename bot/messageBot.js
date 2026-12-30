require('dotenv/config');

const { setTimeout: sleep } = require('node:timers/promises');
const { readPersonaImage } = require('../utils/supaImage');
const { recordMessage, reloadLog } = require('../utils/messageBotLog');
const { PERSONAS } = require('./messageBotPersona');
const { buildReplyPrompt } = require('./prompts/messageBot-prompts');
const COMMANDS = new Set(['!clear', '!logcheck', '!reload']);
const MESSAGE_MODEL = 'gemini-4-neon';
const GENERATION_CONFIG = { responseMimeType: 'application/json' };

// 문자열 안의 괄호나 이스케이프된 따옴표는 경계로 취급하지 않습니다.
function* jsonFragments(text, open, close) {
  let start, depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (depth === 0) {
      if (c !== open) continue;
      start = i;
      depth = 1;
    } else if (quoted && c === '\\') {
      i++;
    } else if (c === '"') {
      quoted = !quoted;
    } else if (!quoted && c === open) {
      depth++;
    } else if (!quoted && c === close && --depth === 0) {
      const fragment = text.slice(start, i + 1);
      try {
        yield JSON.parse(fragment);
      } catch {
        // 모델이 문자열 안에 실제 개행을 출력한 경우에만 보정합니다.
        const fixed = fragment.replace(/"(?:[^"\\]|\\.)*"/g, s => s.replace(/\r?\n/g, '\\n'));
        try { yield JSON.parse(fixed); } catch { /* 다음 후보를 확인합니다. */ }
      }
    }
  }
}

function normalizeBubbles(items) {
  const bubbles = [];
  for (const item of items) {
    const body = typeof item?.body === 'string' ? item.body.trim() : '';
    const description = item?.media?.description;
    const media = typeof description === 'string' && description.trim() ? `[${description.trim()}]` : '';
    const content = [body, media].filter(Boolean).join('\n').replace(/\\n/g, '\n');
    if (!content) continue;
    const delay = Number(item.delayMs);
    const delayMs = bubbles.length && Number.isFinite(delay) ? Math.min(10000, Math.max(0, Math.round(delay))) : 0;
    bubbles.push({ body: content, delayMs });
  }
  return bubbles;
}

function parseReply(text) {
  for (const items of jsonFragments(text, '[', ']')) {
    const bubbles = normalizeBubbles(items);
    if (bubbles.length) return bubbles;
  }
  // 배열이 잘리거나 쉼표가 잘못된 경우에도 온전한 메시지 객체만 복구합니다.
  const bubbles = normalizeBubbles(jsonFragments(text, '{', '}'));
  if (!bubbles.length) throw new Error('응답에서 메시지를 찾지 못했습니다.');
  return bubbles;
}

async function requestReply({ contents, systemInstruction }) {
  const { sendVertexRequest } = require('../utils/geminiRequest');
  return sendVertexRequest(contents, GENERATION_CONFIG, MESSAGE_MODEL, systemInstruction);
}

function countPromptTokens(prompt) {
  const { countVertexTokens } = require('../utils/geminiRequest');
  return countVertexTokens(prompt, MESSAGE_MODEL, GENERATION_CONFIG);
}

function formatApiError(error) {
  const status = error.httpStatus ?? error.response?.status;
  const type = error.apiStatus ?? error.response?.data?.error?.status ?? error.code;
  const descriptions = {
    400: '잘못된 요청', 401: '인증 실패', 403: '권한 부족', 404: '모델 또는 리소스 없음',
    429: '요청 한도 초과', 500: '서버 내부 오류', 503: '서비스 일시 중단', 504: '서버 응답 시간 초과',
    ECONNABORTED: '요청 시간 초과', ETIMEDOUT: '연결 시간 초과', ECONNRESET: '연결 끊김',
    ENOTFOUND: '서버 주소 확인 실패', EMPTY_RESPONSE: '빈 응답', SAFETY: '안전 필터로 차단',
    MAX_TOKENS: '출력 토큰 한도 도달',
  };
  // API 키, 요청 URL, 대화 본문이 포함될 수 있는 원본 오류 메시지는 출력하지 않습니다.
  const codes = [type, error.apiReason].filter(code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code));
  if (Number.isInteger(status)) codes.unshift(`HTTP ${status}`);
  const description = descriptions[status] ?? descriptions[type];
  return `Vertex AI API 오류 · ${codes.join(' / ') || '원인 미상'}${description ? ` (${description})` : ''}`;
}

function createSession(persona) {
  return {
    persona, history: [], pending: [], failed: [], log: { count: 0 },
    receiving: Promise.resolve(), queue: Promise.resolve(), cleared: false,
  };
}

function sendCommandResponse(channel, text) {
  // 메시지 미리보기에 코드 펜스가 있어도 시스템 응답 블록이 닫히지 않게 합니다.
  const safe = text.replace(/`{3,}/g, run => [...run].join('\u200b'));
  return channel.send({ content: '```\n' + safe + '\n```', allowedMentions: { parse: [] } })
    .catch(() => console.error('[messageBot] 명령어 응답 전송 실패'));
}

async function sendLogReport(channel, session, batch, countTokens) {
  const { count, first, last } = session.log;
  let content = `현재 로그 메시지 수: ${count}개`;
  if (count) {
    const preview = line => line.length > 400 ? line.slice(0, 400) + '…' : line;
    content += `\n첫 메시지: ${preview(first)}\n마지막 메시지: ${preview(last)}`;
  }
  try {
    const prompt = buildReplyPrompt(session.persona, session.history, session.failed.concat(batch));
    const tokens = await countTokens(prompt);
    content += `\n현재 입력 토큰 수: ${tokens.toLocaleString('ko-KR')}개`;
  } catch (error) {
    content += `\n현재 입력 토큰 수: 조회 실패 (${formatApiError(error)})`;
  }
  if (!session.cleared) await sendCommandResponse(channel, content);
}

async function reply(session, channel, batch, request, wait) {
  if (session.cleared) return;
  // 전송에 실패한 입력이 있으면 다음 요청 맨 앞에 붙입니다.
  const messages = session.failed.concat(batch);
  if (!messages.length) return;
  session.failed = [];
  const sent = [];
  let stage = 'request';
  try {
    const prompt = buildReplyPrompt(session.persona, session.history, messages);
    // 반응 권한이 없거나 대상이 삭제돼도 요청은 그대로 진행합니다.
    const lastId = messages.at(-1).id;
    if (lastId) {
      channel.messages.react(lastId, '✅').catch(() => console.warn('[messageBot] 체크 반응 실패'));
    }
    const response = await request(prompt);
    if (session.cleared) return;
    stage = 'parse';
    const bubbles = parseReply(response);
    stage = 'send';
    for (const { body, delayMs } of bubbles) {
      if (delayMs > 0) {
        await channel.sendTyping().catch(() => {});
        if (session.cleared) return;
        await wait(delayMs);
        if (session.cleared) return;
      }
      // Discord의 2,000자 제한을 넘을 때만 나누고 이모지의 서로게이트 쌍을 보존합니다.
      let offset = 0;
      while (offset < body.length) {
        let end = Math.min(offset + 2000, body.length);
        if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
        const content = body.slice(offset, end);
        const chunkDelay = offset === 0 ? delayMs : 0;
        offset = end;
        if (!content.trim()) continue;
        const result = await channel.send({ content, allowedMentions: { parse: [] } });
        if (session.cleared) return;
        const entry = { id: result?.id, role: 'model', text: content, delayMs: chunkDelay };
        recordMessage(session, entry);
        sent.push(entry);
      }
    }
  } catch (error) {
    if (session.cleared) return;
    let notice = sent.length ? '답변 일부를 전송하지 못했습니다.' : 'Discord 전송 실패';
    if (stage === 'request') notice = formatApiError(error);
    if (stage === 'parse') notice = 'Vertex AI 응답 형식 오류';
    console.error('[messageBot]', notice);
    if (!sent.length) {
      session.failed = messages;
      notice += '\n`...`을 다시 보내면 재시도합니다.';
    }
    await channel.send(notice).catch(() => {});
  }
  if (session.cleared) return;
  if (sent.length) {
    session.history = session.history.concat(messages, sent);
  }
}

function createMessageHandler({
  ownerId, personas = PERSONAS, request = requestReply, countTokens = countPromptTokens, wait = sleep, download,
}) {
  if (!ownerId) throw new Error('MESSAGE_BOT_USER_ID를 설정하세요.');
  const sessions = new Map();
  for (const persona of personas) {
    if (!persona.channelId) continue;
    if (typeof persona.channelId !== 'string') {
      throw new Error(`${persona.name}의 channelId를 따옴표로 감싼 문자열로 입력하세요.`);
    }
    if (sessions.has(persona.channelId)) throw new Error(`중복된 캐릭터 채널: ${persona.channelId}`);
    sessions.set(persona.channelId, createSession(persona));
  }
  if (!sessions.size) throw new Error('messageBotPersona.js의 캐릭터 채널을 하나 이상 설정하세요.');

  return async function onMessage(message) {
    if (message.author.bot || message.author.id !== ownerId) return;
    const session = sessions.get(message.channelId);
    if (!session) return;
    const hasAttachment = Boolean(message.attachments?.size);
    const text = message.content;
    if (!text.trim() && !hasAttachment) return;
    const command = hasAttachment ? '' : text.trim().toLowerCase();
    const label = hasAttachment ? `${text} [이미지]`.trim() : text;
    console.log(`[messageBot][${session.persona.name}][${message.channelId}] 나:`, label);
    if (message.deletable && (COMMANDS.has(command) || (!hasAttachment && text === '...'))) {
      message.delete().catch(() => console.warn('[messageBot] 명령어 삭제 실패'));
    }
    if (command === '!clear') {
      // 이전 요청의 완료를 기다리지 않고 새 대화를 시작합니다.
      session.cleared = true;
      sessions.set(message.channelId, createSession(session.persona));
      return sendCommandResponse(message.channel, '이 채널의 대화 기록과 대기 메시지를 초기화했습니다.');
    }
    const batch = session.pending;
    if (command === '!logcheck') {
      // 먼저 도착한 입력과 답변까지만 반영합니다. 토큰 조회 중에도 새 입력을 받습니다.
      session.receiving = session.receiving.then(() => session.queue);
      await session.receiving;
      if (session.cleared) return;
      return sendLogReport(message.channel, session, batch, countTokens);
    }
    if (command === '!reload') {
      // 기존 입력과 답변이 끝난 뒤 동기화하고, 이후 입력은 동기화 뒤에 처리합니다.
      session.receiving = session.receiving.then(async () => {
        await session.queue;
        if (session.cleared) return;
        let notice;
        try {
          await reloadLog(session, message.channel, batch, download);
          notice = `이 채널의 대화 기록을 갱신했습니다. 현재 메시지 수: ${session.log.count}개`;
        } catch {
          notice = '기록을 불러오지 못해 기존 로그를 유지했습니다. 메시지 기록 보기 권한과 첨부 파일을 확인해 주세요.';
        }
        if (!session.cleared) await sendCommandResponse(message.channel, notice);
      });
      return session.receiving;
    }
    if (hasAttachment || text !== '...') {
      // 이미지 다운로드가 끝나기 전에 다음 메시지가 와도 입력 순서를 유지합니다.
      session.receiving = session.receiving.then(async () => {
        if (session.cleared) return;
        const { image, error } = hasAttachment ? await readPersonaImage(message.attachments, download) : {};
        if (session.cleared) return;
        if (error) {
          await message.channel.send(error).catch(() => console.error('[messageBot] 첨부 오류 안내 전송 실패'));
          return;
        }
        const entry = {
          id: message.id, role: 'user', text, image,
          attachmentId: message.attachments?.keys().next().value,
        };
        batch.push(entry);
        recordMessage(session, entry);
      });
      return session.receiving;
    }

    // 첫 await 전에 묶음을 확정해야 삭제/생성 중 도착한 메시지가 섞이지 않습니다.
    session.pending = [];
    await session.receiving;
    if (session.cleared) return;
    if (!batch.length && !session.failed.length) return;
    session.queue = session.queue.then(() => reply(session, message.channel, batch, request, wait));
    return session.queue;
  };
}

async function start() {
  const { Client, Events, GatewayIntentBits } = require('discord.js');
  const { MESSAGE_BOT_TOKEN, MESSAGE_BOT_USER_ID, VERTEX_JSON } = process.env;
  if (!MESSAGE_BOT_TOKEN) throw new Error('MESSAGE_BOT_TOKEN을 설정하세요.');
  if (!VERTEX_JSON) throw new Error('Vertex AI 사용을 위해 VERTEX_JSON을 설정하세요.');
  const handleMessage = createMessageHandler({ ownerId: MESSAGE_BOT_USER_ID });
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });
  client.once(Events.ClientReady, () => console.log('Message Bot Ready!'));
  client.on(Events.MessageCreate, handleMessage);
  await client.login(MESSAGE_BOT_TOKEN);
}

if (require.main === module) {
  start().catch(error => {
    console.error('[messageBot]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { createMessageHandler, parseReply };
