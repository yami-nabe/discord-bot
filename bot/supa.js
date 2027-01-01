require('dotenv/config');

// 무시할 디스코드 사용자 ID를 문자열로 한 줄에 하나씩 추가하세요.
const BLACKLISTED_USER_IDS = new Set([
  
]);

const DEFAULT_GEMINI_MODEL = 'gemini-4-neon';

const {
  Client,
  Events,
  GatewayIntentBits,
  InteractionType,
  MessageFlags,
} = require('discord.js');

const { sendLongMessage } = require('../utils/functions');
const { sendVertexRequest } = require('../utils/geminiRequest');
const { searchQuota, parseSearchRequest } = require('../utils/supaSearch');
const { readPersonaMedia } = require('../utils/supaImage');
const { PERSONAS, DEFAULT_PERSONA, matchPersonaRequest } = require('./prompts/personas');
const {
  handleGachaCommand,
  getGachaInfo,
  getGachaList,
  getMyGachaInfo,
  useCeilingCoupon,
  getGachaStatsCommand,
} = require('./gacha/gacha-function');
const { getUser } = require('./gacha/gacha-user');
const { hasBatchim } = require('./gacha/gacha-format');
const {
  buildSummaryPrompt,
  buildReplyPrompt,
  buildSearchPrompt,
  buildSearchContext,
} = require('./prompts/supa-prompts');

// ───────────────────────────────────────────────
// 디스코드 클라이언트 설정
// ───────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
});

// 요약 및 명령어 허용 채널별 대화 유지 시간(분)
// 각 메시지가 작성된 시점부터 계산합니다. 0이면 이전 대화와 응답 캐시를 사용하지 않습니다.
const CHANNEL_CONTEXT_MINUTES = {
  '1327739713427341343': 50,
  '669564959709200407': 50,
  '1408784608820068443': 50,
  '1246070709789261924': 50,
  '1390323074112421994': 50,
};
const ALLOWED_CHANNELS = Object.keys(CHANNEL_CONTEXT_MINUTES);
const RESPONSE_CACHE_MS = 5 * 60 * 1000;

// 5성/6성 축하 메시지를 보낼 채널
const GACHA_CELEBRATION_CHANNEL_ID = '1327739713427341343';

client.once(Events.ClientReady, () => {
  console.log(`Supa Memory (gemini) Ready!`);
});

// ───────────────────────────────────────────────
// 시간 포맷
// ───────────────────────────────────────────────
function formatTimestamp(timestamp) {
  const d = new Date(timestamp + 9 * 3600 * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(
    d.getUTCMinutes()
  ).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
}

// ───────────────────────────────────────────────
// TimedLog 클래스
// ───────────────────────────────────────────────
class TimedLog {
  constructor(minutes) {
    this.retentionMs = (Number.isFinite(minutes) && minutes >= 0 ? minutes : 50) * 60 * 1000;
    this.log = [];
    this.generation = 0;
    this.nextExpiry = Infinity;
    this.lastResponse = null;
    this.lastResponseExpiresAt = 0;
    this.lastResponseModel = '';
    this.lastReplyResponse = null;
    this.lastReplyExpiresAt = 0;
    this.lastReplyRequestKey = '';
  }

  add(entry) {
    this.log.push(entry);
    this.nextExpiry = Math.min(this.nextExpiry, entry.timestamp + this.retentionMs);
    this.cleanup();
  }

  cleanup() {
    const now = Date.now();
    if (now < this.nextExpiry) return;

    // 비동기 응답이 뒤늦게 추가되면 저장 순서와 작성 시간 순서가 다를 수 있습니다.
    this.nextExpiry = Infinity;
    this.log = this.log.filter((entry) => {
      const expiresAt = entry.timestamp + this.retentionMs;
      if (expiresAt <= now) return false;
      this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
      return true;
    });
  }

  getLog() {
    this.cleanup();
    return this.log;
  }

  // 요청 시점의 대화 중 하나라도 만료되면 해당 응답을 재사용하지 않습니다.
  cacheDeadline() {
    return Math.min(this.nextExpiry, Date.now() + Math.min(RESPONSE_CACHE_MS, this.retentionMs));
  }

  setLastResponse(text, model, expiresAt) {
    if (expiresAt <= Date.now()) return;
    this.lastResponse = text;
    this.lastResponseExpiresAt = expiresAt;
    this.lastResponseModel = model;
  }

  getLastResponse(model) {
    if (
      Date.now() < this.lastResponseExpiresAt &&
      this.lastResponseModel === model
    )
      return this.lastResponse;
    return null;
  }

  setLastReplyResponse(text, requestKey, expiresAt) {
    if (expiresAt <= Date.now()) return;
    this.lastReplyResponse = text;
    this.lastReplyExpiresAt = expiresAt;
    this.lastReplyRequestKey = requestKey;
  }

  getLastReplyResponse(requestKey) {
    if (
      Date.now() < this.lastReplyExpiresAt &&
      this.lastReplyRequestKey === requestKey
    )
      return this.lastReplyResponse;
    return null;
  }

  logCheck() {
    this.cleanup();
    if (!this.log.length) return 'The log is empty.';
    const first = this.log[0];
    const last = this.log[this.log.length - 1];
    return `First message:\nAuthor: ${first.author}, Time: ${formatTimestamp(
      first.timestamp
    )}, Content: ${first.content}\n\nLast message:\nAuthor: ${
      last.author
    }, Time: ${formatTimestamp(last.timestamp)}, Content: ${last.content}`;
  }

  clearPersonaLogs() {
    this.log = this.log.filter((entry) => entry.source !== 'persona');
    this.nextExpiry = 0;
    this.cleanup();
    // 초기화 전에 시작한 비동기 요청이 기록과 캐시를 다시 채우지 못하게 합니다.
    this.generation++;
    this.lastResponse = null;
    this.lastResponseExpiresAt = 0;
    this.lastResponseModel = '';
    this.lastReplyResponse = null;
    this.lastReplyExpiresAt = 0;
    this.lastReplyRequestKey = '';
  }
}

const channelLogs = new Map();

// ───────────────────────────────────────────────
// 로그 → LLM 텍스트 변환
// ───────────────────────────────────────────────
function logToText(channelId) {
  const log = channelLogs.get(channelId);
  if (!log) return 'No logs available.';

  const entries = log.getLog();
  const map = new Map();
  let n = 1;

  entries.forEach((msg) => {
    if (msg.personaName) return;
    if (!map.has(msg.author)) {
      map.set(msg.author, `챗붕 ${n}`);
      n++;
    }
  });

  return entries
    .map(
      (m) =>
        `${m.personaName || map.get(m.author)} ${formatTimestamp(m.timestamp)}\n${m.content}`
    )
    .join('\n');
}

// ───────────────────────────────────────────────
// 요약 요청
// ───────────────────────────────────────────────
function editSupaOutput(text) {
  return text.replace(/`/g, '');
}

async function requestSummary(channelId, model = DEFAULT_GEMINI_MODEL) {
  const log = channelLogs.get(channelId);
  if (!log) return null;
  const generation = log.generation;

  const cached = log.getLastResponse(model);
  if (cached) return cached;

  const prompt = buildSummaryPrompt(logToText(channelId));
  const expiresAt = log.cacheDeadline();
  const response = await sendVertexRequest(prompt, {}, model);

  if (log.generation !== generation) return null;
  log.setLastResponse(response, model, expiresAt);
  return editSupaOutput(response);
}

async function requestReply(
  channelId,
  userRequest,
  {
    persona = DEFAULT_PERSONA,
    model = DEFAULT_GEMINI_MODEL,
    contextLogText = logToText(channelId),
    searchQuery = null,
    image = null,
  } = {}
) {
  const log = channelLogs.get(channelId);
  if (!log) return null;
  const generation = log.generation;

  // 이미지와 검색 결과는 현재 요청에만 사용합니다.
  const requestKey = !image && searchQuery === null
    ? JSON.stringify([persona.id, model, userRequest]) : null;
  const cached = requestKey && log.getLastReplyResponse(requestKey);
  if (cached) return cached;

  const expiresAt = log.cacheDeadline();
  const { contents, systemInstruction } = buildReplyPrompt(
    contextLogText, userRequest, persona, channelId, image
  );
  if (searchQuery !== null) {
    const searchPrompt = buildSearchPrompt(searchQuery);
    searchQuota.consume();
    const searchResult = await sendVertexRequest(
      searchPrompt.contents, {}, model, searchPrompt.systemInstruction, { googleSearch: true }
    );
    if (log.generation !== generation) return null;
    contents.push({ role: 'user', parts: [{ text: buildSearchContext(searchQuery, searchResult) }] });
  }
  const response = editSupaOutput(
    await sendVertexRequest(contents, {}, model, systemInstruction)
  );

  if (log.generation !== generation) return null;
  if (requestKey) log.setLastReplyResponse(response, requestKey, expiresAt);
  return response;
}

function getSearchFooter() {
  try {
    return `\n\n🔎 오늘 남은 검색: ${searchQuota.getStatus().remaining}/200회 · 매일 00:00 KST 초기화`;
  } catch {
    return '\n\n🔎 오늘 남은 검색: 확인 불가 (횟수 파일 확인 필요)';
  }
}

// ───────────────────────────────────────────────
// 슬래시 커맨드 처리
// ───────────────────────────────────────────────
client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.type !== InteractionType.ApplicationCommand) return;

  if (!ALLOWED_CHANNELS.includes(interaction.channelId)) {
    await interaction.reply({
      content: '이 명령어는 지정된 채널에서만 사용 가능합니다.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName === 'persona') {
    const personaList = PERSONAS
      .map((persona) => `- ${persona.emoji} **${persona.name}**`)
      .join('\n');
    await interaction.reply({ content: `## 호출 가능 봇 목록\n\n${personaList}` });
    return;
  }

  if (interaction.commandName === 'gacha') {
    const result = await handleGachaCommand(interaction.user.id, interaction.channelId);
    if (result && result.meta?.isNoTicket) {
      await interaction.reply({
        content: result.plainText,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (result.embed) {
      result.embed.setAuthor({
        name: interaction.user.username,
        iconURL: interaction.user.displayAvatarURL(),
      });
      await interaction.reply({ embeds: [result.embed] });
      // 5성 또는 6성 뽑은 경우 축하 채널에 자랑 메시지 전송
      if (result.meta?.celebrationChars?.length > 0) {
        try {
          const celebrationChannel = await interaction.client.channels.fetch(GACHA_CELEBRATION_CHANNEL_ID);
          const charDisplay = result.meta.celebrationChars
            .map((c) => `${c.emoji} **${c.name}** (${c.rarity}⭐)`)
            .join(', ');
          const message = `🎉 **${interaction.user.username}**님이 가챠에서 대박을 터뜨렸어요! ${charDisplay}`;
          await celebrationChannel.send(message);
        } catch (err) {
          console.error('[가챠 축하] 채널 메시지 전송 실패:', err);
        }
      }
      if (result.meta?.bonusTicketGranted) {
        try {
          await interaction.followUp({
            content: `🎉 **${interaction.user.username}**님이 보너스를 터뜨렸어요! 추가 가챠권 1회 지급!`,
          });
        } catch (err) {
          console.error('[가챠 보너스] 채널 메시지 전송 실패:', err);
        }
      }
    } else {
      await interaction.reply({ content: String(result) });
    }
    return;
  }

  if (interaction.commandName === 'gachainfo') {
    await interaction.reply({ content: await getGachaInfo() });
    return;
  }

  if (interaction.commandName === 'gachalist') {
    await interaction.reply({ content: await getGachaList() });
    return;
  }

  if (interaction.commandName === 'mygacha') {
    await interaction.reply({ content: await getMyGachaInfo(interaction.user.id) });
    return;
  }

  if (interaction.commandName === 'gachastats') {
    await interaction.reply({ content: getGachaStatsCommand() });
    return;
  }

  if (interaction.commandName === 'coupon') {
    const userId = interaction.user.id;
    const user = await getUser(userId);

    if (!user || user.ceilingCoupons < 1) {
      await interaction.reply({
        content: '천장 쿠폰이 부족합니다.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const target = interaction.options.getString('대상');

    if (target) {
      const res = await useCeilingCoupon(userId, target);
      if (!res.ok)
        return interaction.reply({ content: res.error, flags: MessageFlags.Ephemeral });

      await interaction.reply(
        `5성 캐릭터 ${res.character.emoji} **${res.character.name}**을(를) 교환하셨습니다!`
      );
      return;
    }
  }
});

// ───────────────────────────────────────────────
// 일반 메시지 처리
// ───────────────────────────────────────────────
client.on('messageCreate', async (message) => {
  if (!ALLOWED_CHANNELS.includes(message.channelId)) return;
  if (message.author.bot) return;
  if (BLACKLISTED_USER_IDS.has(message.author.id)) return;

  if (!channelLogs.has(message.channelId))
    channelLogs.set(message.channelId, new TimedLog(CHANNEL_CONTEXT_MINUTES[message.channelId]));

  const log = channelLogs.get(message.channelId);
  const generation = log.generation;

  if (/!logcheck/i.test(message.content)) {
    if(message.author.id !== '309989582240219137') return;
    await sendLongMessage(message, log.logCheck());
    return;
  }

  if (/^\s*!clear\s*$/i.test(message.content)) {
    log.clearPersonaLogs();
    await message.reply('이 채널의 모든 페르소나 질답 기록과 응답 캐시가 초기화되었습니다. 일반 대화 기록은 유지됩니다.');
    return;
  }

  // 이모지 반응 이스터에그
  if (/(링[\s\\]*크|link)/.test(message.content)) {
    try {
      await message.react('1322877094707068950');
    } catch {}
  }

  if (/아[^가-힣]*하|aha/.test(message.content)) {
    try {
      await message.react('1567108399697760286');
    } catch {}
  }

  if (/도로|doro/.test(message.content)) {
    try {
      await message.react('1567109021997998121');
    } catch {}
  }

  const personaRequest = matchPersonaRequest(message.content);
  if (personaRequest) {
    if (log.generation !== generation) return;
    let searchRequested = false;
    try {
      if (!personaRequest.persona) {
        const particle = hasBatchim(personaRequest.name.slice(-1)) ? '은' : '는';
        await message.reply(`해당 이름 ${personaRequest.name}${particle} 존재하지 않는 페르소나입니다.`);
        return;
      }

      const { userRequest, searchQuery } = parseSearchRequest(personaRequest.userRequest);
      searchRequested = searchQuery !== null;
      if (searchRequested && !searchQuery) {
        await message.reply('검색할 내용을 --search 뒤에 입력해 주세요.' + getSearchFooter());
        return;
      }

      const { image, error } = await readPersonaMedia(message);
      if (log.generation !== generation) return;
      if (error) {
        await message.reply(error);
        return;
      }

      await message.react('✅');
      if (log.generation !== generation) return;
      const { persona } = personaRequest;
      // 실패한 질답은 저장하지 않고, 응답 전송까지 성공한 뒤 로그에 추가한다.
      const contextLogText = logToText(message.channelId);
      const requestTimestamp = Date.now();
      const text = await requestReply(
        message.channelId,
        userRequest,
        { persona, contextLogText, searchQuery, image }
      );
      if (log.generation !== generation || text === null) return;
      // 로그와 캐시는 본문을 유지하고, 디스코드 출력에만 캐릭터 헤더를 붙입니다.
      const footer = searchRequested ? getSearchFooter() : '';
      await sendLongMessage(message, `## ${persona.emoji} **${persona.name}**\n\n${text}${footer}`);
      if (log.generation !== generation) return;

      log.add({
        timestamp: requestTimestamp,
        content: image ? `${message.content} [${image.mimeType === 'video/webm' ? '동영상' : '이미지'}]` : message.content,
        author: message.author.id,
        source: 'persona',
        personaId: persona.id,
      });

      log.add({
        timestamp: Date.now(),
        content: text,
        author: `__persona:${persona.id}__`,
        source: 'persona',
        personaId: persona.id,
        personaName: persona.name,
      });
      return;
    } catch (error) {
      if (log.generation !== generation) return;
      console.error('API Error:', error);
      await message.reply(`에러 발생:
\`\`\`
${error.message}
\`\`\`${searchRequested ? getSearchFooter() : ''}`);
    }
    return;
  }

  if (/!supa/i.test(message.content) || /!슈메/u.test(message.content)) {
    if (log.generation !== generation) return;
    try{
      await message.react('✅');
      if (log.generation !== generation) return;
      const text = await requestSummary(message.channelId);
      if (log.generation !== generation || text === null) return;
      await sendLongMessage(message, text);
      return;
    } catch (error) {
      if (log.generation !== generation) return;
      console.error('API Error:', error);
      await message.reply(`에러 발생:
\`\`\`
${error.message}
\`\`\``);
}
    return;
  }

  // 기본적으로 로그로 저장
  log.add({
    timestamp: Date.now(),
    content: message.content,
    author: message.author.id,
  });
});

// ───────────────────────────────────────────────
// 로그인
// ───────────────────────────────────────────────
client.login(process.env.SUPA_TOKEN);
