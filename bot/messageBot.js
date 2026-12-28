require('dotenv/config');

const { setTimeout: sleep } = require('node:timers/promises');
const { PERSONAS } = require('./messageBotPersona');
const { buildReplyPrompt, turn } = require('./prompts/messageBot-prompts');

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
  const { sendGeminiRequest, sendVertexRequest } = require('../utils/geminiRequest');
  const config = { responseMimeType: 'application/json' };
  if (process.env.GEMINI_API_KEY) return sendGeminiRequest(contents, config, systemInstruction);
  return sendVertexRequest(contents, config, 'gemini-4-neon', systemInstruction);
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
  return `Gemini API 오류 · ${codes.join(' / ') || '원인 미상'}${description ? ` (${description})` : ''}`;
}

function createSession(persona) {
  return { persona, history: [], pending: [], failed: [], log: [], queue: Promise.resolve(), cleared: false };
}

function logReport(log) {
  const count = `현재 로그 메시지 수: ${log.length}개`;
  const payload = { content: count, allowedMentions: { parse: [] } };
  if (!log.length) return payload;
  const preview = line => line.length > 400 ? line.slice(0, 400) + '…' : line;
  payload.content += `\n첫 메시지: ${preview(log[0])}\n마지막 메시지: ${preview(log.at(-1))}`;
  const transcript = log.join('\n');
  const full = `${payload.content}\n\n전체 로그\n${transcript}`;
  if (full.length <= 2000) payload.content = full;
  else payload.files = [{ attachment: Buffer.from(transcript), name: 'message-log.txt' }];
  return payload;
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
        await channel.send({ content, allowedMentions: { parse: [] } });
        if (session.cleared) return;
        session.log.push(`${session.persona.name}: ${content}`);
        sent.push({ body: content, delayMs: chunkDelay });
      }
    }
  } catch (error) {
    if (session.cleared) return;
    let notice = sent.length ? '답변 일부를 전송하지 못했습니다.' : 'Discord 전송 실패';
    if (stage === 'request') notice = formatApiError(error);
    if (stage === 'parse') notice = 'Gemini 응답 형식 오류';
    console.error('[messageBot]', notice);
    if (!sent.length) {
      session.failed = messages;
      notice += '\n`...`을 다시 보내면 재시도합니다.';
    }
    await channel.send(notice).catch(() => {});
  }
  if (session.cleared) return;
  if (sent.length) {
    session.history.push(turn('user', JSON.stringify(messages)), turn('model', JSON.stringify(sent)));
  }
}

function createMessageHandler({ ownerId, personas = PERSONAS, request = requestReply, wait = sleep }) {
  if (!ownerId) throw new Error('MESSAGE_BOT_USER_ID를 설정하세요.');
  const sessions = new Map();
  for (const persona of personas) {
    if (!persona.channelId) continue;
    if (sessions.has(persona.channelId)) throw new Error(`중복된 캐릭터 채널: ${persona.channelId}`);
    sessions.set(persona.channelId, createSession(persona));
  }
  if (!sessions.size) throw new Error('messageBotPersona.js의 캐릭터 채널을 하나 이상 설정하세요.');

  return async function onMessage(message) {
    if (message.author.bot || message.author.id !== ownerId) return;
    const session = sessions.get(message.channelId);
    if (!session) return;
    const command = message.content.trim().toLowerCase();
    if (command === '!clear') {
      // 이전 요청의 완료를 기다리지 않고 새 대화를 시작합니다.
      session.cleared = true;
      sessions.set(message.channelId, createSession(session.persona));
      await message.channel.send('이 채널의 대화 기록과 대기 메시지를 초기화했습니다.')
        .catch(() => console.error('[messageBot] 초기화 안내 전송 실패'));
      return;
    }
    if (command === '!logcheck') {
      const report = logReport(session.log);
      try {
        await message.channel.send(report);
      } catch {
        if (report.files && !session.cleared) {
          report.content += '\n전체 로그 첨부에 실패했습니다. 파일 첨부 권한과 용량을 확인해 주세요.';
          delete report.files;
          await message.channel.send(report).catch(() => console.error('[messageBot] 로그 요약 전송 실패'));
        } else {
          console.error('[messageBot] 로그 전송 실패');
        }
      }
      return;
    }
    if (message.content !== '...') {
      if (command) {
        session.pending.push(message.content);
        session.log.push(`나: ${message.content}`);
      }
      return;
    }

    // 첫 await 전에 묶음을 확정해야 삭제/생성 중 도착한 메시지가 섞이지 않습니다.
    const batch = session.pending;
    session.pending = [];
    if (message.deletable) message.delete().catch(() => {});
    if (!batch.length && !session.failed.length) return;
    session.queue = session.queue.then(() => reply(session, message.channel, batch, request, wait));
    return session.queue;
  };
}

async function start() {
  const { Client, Events, GatewayIntentBits } = require('discord.js');
  const { MESSAGE_BOT_TOKEN, MESSAGE_BOT_USER_ID, GEMINI_API_KEY, VERTEX_JSON } = process.env;
  if (!MESSAGE_BOT_TOKEN) throw new Error('MESSAGE_BOT_TOKEN을 설정하세요.');
  if (!GEMINI_API_KEY && !VERTEX_JSON) throw new Error('GEMINI_API_KEY 또는 VERTEX_JSON을 설정하세요.');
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
