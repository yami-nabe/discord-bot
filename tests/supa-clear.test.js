const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { readPersonaImage, readPersonaMedia } = require('../utils/supaImage');
const { matchPersonaRequest } = require('../bot/prompts/personas');
const { buildReplyPrompt } = require('../bot/prompts/supa-prompts');

const TARGET_CHANNEL = '1246070709789261924';
const OTHER_CHANNEL = '1327739713427341343';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Discord 로그인과 외부 API 없이 메시지 처리 전체를 실행합니다.
function loadBot({ request = async () => 'answer', send, search, quota, download, now = Date.now } = {}) {
  const handlers = new Map();
  const apiCalls = [];
  const searchCalls = [];
  quota ||= {
    used: 0,
    consume() {
      if (this.used >= 200) throw new Error('오늘의 검색 한도 200회를 모두 사용했습니다.');
      this.used++;
    },
    getStatus() { return { remaining: 200 - this.used }; },
  };
  const persona = { id: 'test', name: '테스트', emoji: '🤖' };
  const dependencies = {
    'dotenv/config': {},
    'discord.js': {
      Client: class {
        on(event, handler) { handlers.set(event, handler); }
        once() {}
        login() {}
      },
      Events: { ClientReady: 'ready', InteractionCreate: 'interactionCreate' },
      GatewayIntentBits: {},
      InteractionType: {},
      MessageFlags: {},
    },
    '../utils/functions': {
      sendLongMessage: send || (async (message, text) => message.reply(text)),
    },
    '../utils/geminiRequest': {
      sendVertexRequest: async (contents, config, model, systemInstruction, options) => {
        if (options?.googleSearch) {
          searchCalls.push(contents);
          return search ? search(contents) : {
            text: 'verified search findings', sources: [{ title: 'Example', uri: 'https://example.com/' }],
          };
        }
        apiCalls.push({ ...(Array.isArray(contents) ? contents[0] : contents), contents });
        return request(contents);
      },
    },
    '../utils/supaSearch': { ...require('../utils/supaSearch'), searchQuota: quota },
    '../utils/supaImage': {
      readPersonaMedia: (message) => readPersonaMedia(message, download || (() => assert.fail('unexpected download'))),
    },
    './prompts/personas': {
      PERSONAS: [persona], DEFAULT_PERSONA: persona,
      matchPersonaRequest: (content) => matchPersonaRequest(content, [persona]),
    },
    './prompts/supa-prompts': {
      buildReplyPrompt: download ? buildReplyPrompt : (log, userRequest) => ({ contents: [{ log, userRequest }] }),
      buildSummaryPrompt: (log) => ({ log, summary: true }),
      buildSearchPrompt: (query) => ({ contents: [{ role: 'user', parts: [{ text: query }] }] }),
      buildSearchContext: (query, result) => JSON.stringify({ query, result }),
    },
    './gacha/gacha-function': {},
    './gacha/gacha-user': {},
    './gacha/gacha-format': {},
  };
  const context = {
    module: { exports: {} }, console, process: { env: {} },
    Date: class extends Date { static now() { return now(); } },
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../bot/supa.js'), 'utf8');
  vm.runInNewContext(source + '\nmodule.exports = { channelLogs, logToText, BLACKLISTED_USER_IDS, CHANNEL_CONTEXT_MINUTES };', context);
  return {
    ...context.module.exports, apiCalls, searchCalls, quota,
    handle: (message) => handlers.get('messageCreate')(message),
  };
}

function message(content, channelId = TARGET_CHANNEL, overrides = {}) {
  const replies = [];
  return {
    content, channelId, replies, author: { id: 'user', bot: false },
    react: async () => {},
    reply: async (text) => { replies.push(text); },
    ...overrides,
  };
}

function withImages(content, files = [{}], channelId = TARGET_CHANNEL) {
  const attachments = new Map(files.map((file, index) => [String(index), {
    url: 'https://cdn.discordapp.com/attachments/123/456/private.png?signature=secret',
    name: 'private.png', contentType: 'image/png', size: 12, ...file,
  }]));
  return message(content, channelId, { attachments });
}

test('channel windows expire individual messages on the first request after idle time', async () => {
  let now = 0;
  const bot = loadBot({ now: () => now });
  bot.CHANNEL_CONTEXT_MINUTES[TARGET_CHANNEL] = 2;
  bot.CHANNEL_CONTEXT_MINUTES[OTHER_CHANNEL] = 60;
  for (const channel of [TARGET_CHANNEL, OTHER_CHANNEL]) {
    await bot.handle(message('old text', channel));
    await bot.handle(message('@테스트 old question', channel));
  }
  now = 60_000;
  await bot.handle(message('recent text'));
  now = 120_000;
  await bot.handle(message('!supa'));
  assert.match(bot.apiCalls.at(-1).log, /recent text/);
  assert.doesNotMatch(bot.apiCalls.at(-1).log, /old text|old question|answer/);
  await bot.handle(message('@테스트 new question'));
  assert.equal(bot.apiCalls.at(-1).log, bot.apiCalls.at(-2).log);
  now = 55 * 60_000;
  await bot.handle(message('!supa', OTHER_CHANNEL));
  assert.match(bot.apiCalls.at(-1).log, /old text[\s\S]*old question[\s\S]*answer/);
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
});

test('summary and reply caches cannot outlive the context used to create them', async () => {
  let now = 0;
  const bot = loadBot({ now: () => now });
  bot.CHANNEL_CONTEXT_MINUTES[TARGET_CHANNEL] = 10;
  await bot.handle(message('expiring text'));
  const repeat = async () => {
    await bot.handle(message('!supa'));
    await bot.handle(message('@테스트 repeat'));
  };
  now = 9 * 60_000;
  await repeat();
  now = 10 * 60_000 - 1;
  await repeat();
  assert.equal(bot.apiCalls.length, 2);
  now++;
  await repeat();
  assert.equal(bot.apiCalls.length, 4);
  for (const call of bot.apiCalls.slice(2)) {
    assert.doesNotMatch(call.log, /expiring text/);
    assert.match(call.log, /@테스트 repeat/);
  }
});

test('zero minutes disables history and reuse while allowing new requests', async () => {
  const bot = loadBot();
  bot.CHANNEL_CONTEXT_MINUTES[TARGET_CHANNEL] = 0;
  await bot.handle(message('ordinary text'));
  for (const command of ['@테스트 repeat', '@테스트 repeat', '!supa', '!supa']) {
    await bot.handle(message(command));
  }
  assert.equal(bot.apiCalls.length, 4);
  assert.ok(bot.apiCalls.every(call => call.log === ''));
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
});

test('late replies cannot restore expired questions or cache an expired context', async () => {
  let now = 0;
  const started = deferred();
  const pending = deferred();
  const bot = loadBot({ now: () => now, request: async () => {
    started.resolve();
    return pending.promise;
  } });
  bot.CHANNEL_CONTEXT_MINUTES[TARGET_CHANNEL] = 1;
  await bot.handle(message('old text'));
  const task = bot.handle(message('@테스트 delayed question'));
  await started.promise;
  now = 50_000;
  await bot.handle(message('new text'));
  now = 60_000;
  pending.resolve('fresh reply');
  await task;
  const log = bot.logToText(TARGET_CHANNEL);
  assert.doesNotMatch(log, /old text|delayed question/);
  assert.match(log, /new text[\s\S]*fresh reply/);
  assert.equal(bot.channelLogs.get(TARGET_CHANNEL).lastReplyResponse, null);
});

test('blacklisted users are silently ignored before reactions, commands, logging and API calls', async () => {
  const bot = loadBot();
  const id = '123456789012345678';
  bot.BLACKLISTED_USER_IDS.add(id);
  let reactions = 0;
  for (const content of ['일반 대화', '@테스트 link --search 질문', '!supa', '!clear']) {
    const input = message(content, TARGET_CHANNEL, {
      author: { id, bot: false },
      react: async () => { reactions++; },
    });
    await bot.handle(input);
    assert.deepEqual(input.replies, []);
  }
  assert.equal(reactions, 0);
  assert.equal(bot.channelLogs.size, 0);
  assert.equal(bot.apiCalls.length, 0);
  assert.equal(bot.searchCalls.length, 0);
  await bot.handle(message('@테스트 질문'));
  assert.equal(bot.apiCalls.length, 1);
});

test('only the current question gets the image, even with identical cached text and repeated uploads', async () => {
  const question = '@테스트 뭐가 보여?';
  let downloads = 0;
  const bot = loadBot({
    download: async () => ({ data: Buffer.from('image-' + ++downloads) }),
    request: async (contents) => JSON.stringify(contents).includes('inlineData') ? 'image answer' : 'text answer',
  });
  await bot.handle(message(question));
  for (let i = 1; i <= 2; i++) {
    await bot.handle(withImages(question));
    const { contents } = bot.apiCalls[i];
    const parts = contents.flatMap(m => m.parts).filter(p => p.inlineData);
    assert.deepEqual(parts, [{ inlineData: {
      mimeType: 'image/png', data: Buffer.from('image-' + i).toString('base64'),
    } }]);
    const turn = contents.find(m => m.parts.includes(parts[0]));
    assert.equal(turn.role, 'user');
    assert.ok(turn.parts.some(p => p.text?.includes('뭐가 보여?')));
    assert.doesNotMatch(JSON.stringify(contents), /private\.png|signature=secret/);
  }
  const log = bot.channelLogs.get(TARGET_CHANNEL);
  assert.equal(log.lastReplyResponse, 'text answer');
  assert.equal(log.getLog().at(-2).content, question + ' [이미지]');
  assert.equal(log.getLog().at(-1).content, 'image answer');
  await bot.handle(message('@테스트 다음 질문'));
  await bot.handle(message('!supa'));
  for (const value of [log, ...bot.apiCalls.slice(3)]) {
    assert.match(JSON.stringify(value), /\[이미지\]/);
    assert.doesNotMatch(JSON.stringify(value), /private\.png|inlineData|aW1hZ2Ut|signature=secret/);
  }
});

test('image-only calls and searches attach the file to the persona reply only', async () => {
  const bot = loadBot({ download: async () => ({ data: Buffer.from('image') }) });
  await bot.handle(withImages('@테스트', [{ contentType: null, name: 'image.JPG' }], OTHER_CHANNEL));
  await bot.handle(withImages('@테스트 설명 --search 검색어', [{}], '1390323074112421994'));
  assert.match(JSON.stringify(bot.apiCalls[0].contents), /image\/jpeg/);
  assert.match(JSON.stringify(bot.apiCalls[1].contents), /image\/png/);
  assert.equal(bot.searchCalls.length, 1);
  assert.doesNotMatch(JSON.stringify(bot.searchCalls), /inlineData|private\.png/);
  assert.equal(bot.channelLogs.get(OTHER_CHANNEL).lastReplyResponse, null);
  assert.match(bot.logToText(OTHER_CHANNEL), /@테스트 \[이미지\]/);
});

test('invalid or unavailable images do not use search quota, call Gemini or enter the log', async () => {
  let downloads = 0;
  const bot = loadBot({ download: async (url) => { downloads++; throw new Error(url); } });
  for (const [files, expected] of [
    [[{}, {}], /1장/], [[{ contentType: 'text/plain' }], /이미지 파일/],
    [[{ size: 51 * 1024 * 1024 }], /50MB/], [[{}], /다시 첨부/],
  ]) {
    const input = withImages('@테스트 --search 검색어', files);
    await bot.handle(input);
    assert.match(input.replies[0], expected);
    assert.doesNotMatch(input.replies[0], /private\.png|secret/);
  }
  assert.equal(downloads, 1);
  assert.equal(bot.quota.used, 0);
  assert.equal(bot.apiCalls.length, 0);
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
});

test('clear during an image download cancels the old request before search and reply', async () => {
  const started = deferred();
  const pending = deferred();
  const bot = loadBot({ download: async () => { started.resolve(); return pending.promise; } });
  const input = withImages('@테스트 --search 검색어');
  const task = bot.handle(input);
  await started.promise;
  await bot.handle(message('!clear'));
  pending.resolve({ data: Buffer.from('old image') });
  await task;
  assert.equal(input.replies.length, 0);
  assert.equal(bot.quota.used, 0);
  assert.equal(bot.apiCalls.length, 0);
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
});

test('clear preserves ordinary conversation and removes persona context and caches only in its own channel', async () => {
  const bot = loadBot();
  for (const channelId of [TARGET_CHANNEL, OTHER_CHANNEL]) {
    await bot.handle(message('ordinary conversation', channelId));
    await bot.handle(message('@테스트 question', channelId));
    await bot.handle(message('!supa', channelId));
  }
  const otherLog = bot.logToText(OTHER_CHANNEL);
  const otherReply = bot.channelLogs.get(OTHER_CHANNEL).lastReplyResponse;
  const otherSummary = bot.channelLogs.get(OTHER_CHANNEL).lastResponse;
  const ordinaryEntry = bot.channelLogs.get(TARGET_CHANNEL).getLog()[0];
  const clear = message(' \t!CLEAR\n');
  await bot.handle(clear);
  assert.match(clear.replies[0], /이 채널/);
  assert.equal(bot.channelLogs.get(TARGET_CHANNEL).getLog().length, 1);
  assert.equal(bot.channelLogs.get(TARGET_CHANNEL).getLog()[0], ordinaryEntry);
  const preservedLog = bot.logToText(TARGET_CHANNEL);
  assert.match(preservedLog, /ordinary conversation/);
  assert.doesNotMatch(preservedLog, /question|answer/);
  assert.equal(bot.channelLogs.get(TARGET_CHANNEL).lastReplyResponse, null);
  assert.equal(bot.channelLogs.get(TARGET_CHANNEL).lastResponse, null);
  assert.equal(bot.logToText(OTHER_CHANNEL), otherLog);
  assert.equal(bot.channelLogs.get(OTHER_CHANNEL).lastReplyResponse, otherReply);
  assert.equal(bot.channelLogs.get(OTHER_CHANNEL).lastResponse, otherSummary);

  const callsBefore = bot.apiCalls.length;
  await bot.handle(message('@테스트 question', OTHER_CHANNEL));
  assert.equal(bot.apiCalls.length, callsBefore, 'other channel retains its cache');
  await bot.handle(message('@테스트 question'));
  assert.equal(bot.apiCalls.length, callsBefore + 1, 'cleared channel makes a fresh request');
  assert.equal(bot.apiCalls.at(-1).log, preservedLog);
  await bot.handle(message('!clear'));
  await bot.handle(message('!supa'));
  assert.equal(bot.apiCalls.at(-1).log, preservedLog);
});

for (const command of ['@테스트 question', '!supa']) {
  test(`clear discards an in-flight ${command} without overwriting a newer response`, async () => {
    const started = deferred();
    const pending = deferred();
    let calls = 0;
    const bot = loadBot({ request: async () => {
      if (++calls === 1) {
        started.resolve();
        return pending.promise;
      }
      return 'new answer';
    } });
    await bot.handle(message('old context'));
    const oldMessage = message(command);
    const oldTask = bot.handle(oldMessage);
    await started.promise;
    await bot.handle(message('!clear'));
    await bot.handle(message('new context'));
    await bot.handle(message(command));
    const contextAfterClear = bot.logToText(TARGET_CHANNEL);
    pending.resolve('old answer');
    await oldTask;
    assert.equal(oldMessage.replies.length, 0);
    assert.equal(bot.logToText(TARGET_CHANNEL), contextAfterClear);
    const cache = command === '!supa' ? 'lastResponse' : 'lastReplyResponse';
    assert.equal(bot.channelLogs.get(TARGET_CHANNEL)[cache], 'new answer');
    assert.match(bot.apiCalls.at(-1).log, /old context/);
    assert.match(bot.apiCalls.at(-1).log, /new context/);
  });
}

test('clear while a reply is being sent prevents its question and answer from being restored', async () => {
  const started = deferred();
  const sending = deferred();
  const bot = loadBot({ send: async () => {
    started.resolve();
    await sending.promise;
  } });
  const task = bot.handle(message('@테스트 question'));
  await started.promise;
  await bot.handle(message('!clear'));
  sending.resolve();
  await task;
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
  assert.equal(bot.channelLogs.get(TARGET_CHANNEL).lastReplyResponse, null);
});

for (const content of ['@테스트 question', '!supa', '@테스트 link', '!supa link']) {
  test(`clear during a delayed reaction does not revive the earlier message: ${content}`, async () => {
    const started = deferred();
    const reacting = deferred();
    const bot = loadBot();
    const task = bot.handle(message(content, TARGET_CHANNEL, {
      react: async () => { started.resolve(); await reacting.promise; },
    }));
    await started.promise;
    await bot.handle(message('!clear'));
    reacting.resolve();
    await task;
    assert.equal(bot.apiCalls.length, 0);
    assert.equal(bot.logToText(TARGET_CHANNEL), '');
  });
}

test('clear preserves an ordinary message whose reaction is still in progress', async () => {
  const started = deferred();
  const reacting = deferred();
  const bot = loadBot();
  const task = bot.handle(message('ordinary link', TARGET_CHANNEL, {
    react: async () => { started.resolve(); await reacting.promise; },
  }));
  await started.promise;
  await bot.handle(message('!clear'));
  reacting.resolve();
  await task;
  assert.equal(bot.apiCalls.length, 0);
  assert.match(bot.logToText(TARGET_CHANNEL), /ordinary link/);
});

test('clearing another channel does not cancel an in-flight reply', async () => {
  const started = deferred();
  const pending = deferred();
  const bot = loadBot({ request: async () => { started.resolve(); return pending.promise; } });
  const otherMessage = message('@테스트 question', OTHER_CHANNEL);
  const task = bot.handle(otherMessage);
  await started.promise;
  await bot.handle(message('!clear'));
  pending.resolve('other channel answer');
  await task;
  assert.match(otherMessage.replies[0], /other channel answer/);
  assert.match(bot.logToText(OTHER_CHANNEL), /other channel answer/);
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
});

test('only a standalone human clear command resets an allowed channel', async () => {
  const bot = loadBot();
  for (const content of ['ordinary conversation', 'say !clear', '!clear extra']) {
    await bot.handle(message(content));
  }
  const saved = bot.logToText(TARGET_CHANNEL);
  await bot.handle(message('!clear', TARGET_CHANNEL, { author: { id: 'bot', bot: true } }));
  await bot.handle(message('!clear', 'not-allowed'));
  assert.equal(bot.logToText(TARGET_CHANNEL), saved);
  assert.equal(bot.channelLogs.has('not-allowed'), false);
});

test('search uses the complete suffix and fresh results, hides sources, and shows a final quota footer', async () => {
  const bot = loadBot();
  for (let attempt = 0; attempt < 2; attempt++) {
    const input = message('@테스트 요약해줘 --search 오늘 뉴스\n추가 검색어');
    await bot.handle(input);
    assert.equal(bot.searchCalls.at(-1)[0].parts[0].text, '오늘 뉴스\n추가 검색어');
    assert.equal(bot.apiCalls.at(-1).userRequest, '요약해줘');
    assert.match(bot.apiCalls.at(-1).contents.at(-1).parts[0].text, /verified search findings/);
    assert.doesNotMatch(input.replies[0], /검색 출처|example\.com/);
    assert.ok(input.replies[0].endsWith(`오늘 남은 검색: ${199 - attempt}/200회 · 매일 00:00 KST 초기화`));
  }
  assert.equal(bot.searchCalls.length, 2);
  assert.doesNotMatch(bot.logToText(TARGET_CHANNEL), /오늘 남은 검색/);
  await bot.handle(message('!clear'));
  assert.equal(bot.quota.used, 2, 'clear cannot restore the search quota');
  const normal = message('@테스트 요약해줘');
  await bot.handle(normal);
  assert.equal(bot.searchCalls.length, 2);
  assert.doesNotMatch(normal.replies[0], /오늘 남은 검색|검색 출처/);
});

test('the search limit is shared across channels and stops before any further API call', async () => {
  const bot = loadBot();
  bot.quota.used = 199;
  await bot.handle(message('@테스트 --search last search'));
  const blocked = message('@테스트 --search extra search', OTHER_CHANNEL);
  await bot.handle(blocked);
  assert.equal(bot.searchCalls.length, 1);
  assert.equal(bot.apiCalls.length, 1);
  assert.match(blocked.replies[0], /한도 200회/);
  assert.match(blocked.replies[0], /남은 검색: 0\/200회/);
});

test('empty search queries do not use quota or call either API', async () => {
  const bot = loadBot();
  const input = message('@테스트 설명 --search  \n');
  await bot.handle(input);
  assert.equal(bot.quota.used, 0);
  assert.equal(bot.searchCalls.length, 0);
  assert.equal(bot.apiCalls.length, 0);
  assert.match(input.replies[0], /검색할 내용/);
});

test('failed searches count once and do not generate an ungrounded answer', async () => {
  const bot = loadBot({ search: async () => { throw new Error('search failed'); } });
  const input = message('@테스트 --search query');
  await bot.handle(input);
  assert.equal(bot.quota.used, 1);
  assert.equal(bot.apiCalls.length, 0);
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
  assert.match(input.replies[0], /남은 검색: 199\/200회/);
});

test('clear during search prevents the subsequent reply and preserves quota consumption', async () => {
  const started = deferred();
  const pending = deferred();
  const bot = loadBot({ search: async () => { started.resolve(); return pending.promise; } });
  const input = message('@테스트 --search query');
  const task = bot.handle(input);
  await started.promise;
  await bot.handle(message('!clear'));
  pending.resolve({ text: 'old result', sources: [] });
  await task;
  assert.equal(input.replies.length, 0);
  assert.equal(bot.apiCalls.length, 0);
  assert.equal(bot.quota.used, 1);
  assert.equal(bot.logToText(TARGET_CHANNEL), '');
});

// Two 32x32 frames: red for 120 ms, blue for 280 ms.
const animations = {
  gif: 'R0lGODlhIAAgAIAAAExpcf8AACH5BAUMAAAALAAAAAAgACAAAAIejI+py+0Po5y02ouz3rz7D4biSJbmiabqyrbuC5sFACH5BAUcAAAALAAAAAAgACAAgExpcQAA/wIejI+py+0Po5y02ouz3rz7D4biSJbmiabqyrbuC5sFADs=',
  webp: 'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAHwAAHwAAQU5JTQYAAAD/////AQBBTk1GKAAAAAAAAAAAAB8AAB8AAHgAAAJWUDhMDwAAAC8fwAcABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AABgBAABWUDhMDwAAAC8fwAcABxDR//4HIqL/AQA=',
};

for (const [type, base64] of Object.entries(animations)) {
  test(type + ' is attached to Gemini as a two-frame WebM with original timing', async () => {
    const bot = loadBot({ download: async () => ({ data: Buffer.from(base64, 'base64') }) });
    const input = withImages('@테스트 설명', [{
      contentType: type === 'gif' ? 'application/octet-stream' : 'image/webp',
      name: 'animation.' + type,
    }]);
    await bot.handle(input);
    assert.equal(bot.apiCalls.length, 1, input.replies.join());
    const { inlineData } = bot.apiCalls[0].contents.flatMap(m => m.parts).find(p => p.inlineData);
    assert.equal(inlineData.mimeType, 'video/webm');
    const video = Buffer.from(inlineData.data, 'base64');
    assert.equal(video.readUInt32BE(), 0x1a45dfa3);
    assert.ok(video.includes('webm') && video.includes('V_VP8'));
    assert.equal(video.readDoubleBE(video.indexOf(Buffer.from('448988', 'hex')) + 3), 400);
    assert.ok(video.includes(Buffer.from('e78178', 'hex'))); // Second cluster at 120 ms
    assert.match(bot.logToText(TARGET_CHANNEL), /\[동영상\]/);
    await bot.handle(message('@테스트 다음 질문'));
    assert.doesNotMatch(JSON.stringify(bot.apiCalls[1]), /inlineData/);
  });
}

test('static WebP passes through unchanged', async () => {
  const data = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
  const { image } = await readPersonaImage(new Map([[0, { contentType: 'image/webp' }]]), async () => ({ data }));
  assert.deepEqual(image, { mimeType: 'image/webp', data: data.toString('base64') });
});

test('broken GIF fails before search and reply', async () => {
  const bot = loadBot({ download: async () => ({ data: Buffer.from('GIF89a') }) });
  const input = withImages('@테스트 --search 검색어', [{ contentType: 'image/gif' }]);
  await bot.handle(input);
  assert.match(input.replies[0], /WebM/);
  assert.equal(bot.apiCalls.length, 0);
  assert.equal(bot.searchCalls.length, 0);
});

test('late KLIPY gifv preview sends the animation, not the thumbnail or proxy URL', async () => {
  const client = new (require('node:events').EventEmitter)();
  const url = 'https://images-ext-1.discordapp.net/external/token/https/static.klipy.com/x.gif';
  const downloads = [];
  const bot = loadBot({ download: async (src, options) => {
    downloads.push(src);
    assert.equal(options.maxRedirects, 0);
    return { data: Buffer.from(animations.gif, 'base64') };
  } });
  const input = message('@테스트 설명 https://klipy.com/gifs/test', TARGET_CHANNEL, {
    client, id: '1', embeds: [],
  });
  const task = bot.handle(input);
  assert.equal(client.listenerCount('messageUpdate'), 1);
  const embeds = [{ type: 'gifv', video: { proxyURL: url }, thumbnail: { url: 'https://static.klipy.com/x.png' } }];
  client.emit('messageUpdate', null, { ...input, id: '2', embeds });
  assert.equal(client.listenerCount('messageUpdate'), 1);
  client.emit('messageUpdate', null, { ...input, embeds });
  await task;
  assert.equal(client.listenerCount('messageUpdate'), 0);
  assert.deepEqual(downloads, [url]);
  assert.equal(bot.apiCalls.length, 1);
  assert.match(JSON.stringify(bot.apiCalls), /video\/webm/);
  assert.doesNotMatch(JSON.stringify(bot.apiCalls), /external\/token/);
  assert.match(bot.logToText(TARGET_CHANNEL), /\[동영상\]/);
});

test('embed image uses actual format even without a file extension', async () => {
  const data = Buffer.from('89504e470d0a1a0a', 'hex');
  const input = message('@테스트 https://example.org/link', TARGET_CHANNEL, {
    embeds: [{ image: { url: 'https://example.org/original', proxyURL: 'https://media.discordapp.net/preview' } }],
  });
  const result = await readPersonaMedia(input, async () => ({ data }));
  assert.deepEqual(result.image, { mimeType: 'image/png', data: data.toString('base64') });
});

test('uses a thumbnail if video fails and never downloads untrusted URLs', async () => {
  const calls = [];
  const thumbnail = 'https://media.tenor.com/static.jpg';
  const video = 'https://static.klipy.com/broken.mp4';
  const input = message('@테스트 https://example.com/', TARGET_CHANNEL, { embeds: [{
    video: { url: video, proxyURL: 'https://127.0.0.1/a' },
    image: { url: 'https://klipy.com.evil.example/a', proxyURL: 'http://media.discordapp.net/a' },
    thumbnail: { url: thumbnail },
  }] });
  const result = await readPersonaMedia(input, async url => {
    calls.push(url);
    if (url === video) throw new Error('unavailable');
    return { data: Buffer.from('ffd8ffe0', 'hex') };
  });
  assert.equal(result.image.mimeType, 'image/jpeg');
  assert.deepEqual(calls, [video, thumbnail]);
});

test('direct uploads take priority over embeds and plain links do not trigger HTTP downloads', async () => {
  const input = withImages('@테스트 https://klipy.com/gifs/test');
  input.embeds = [{ image: { url: 'https://static.klipy.com/a.gif' } }];
  const calls = [];
  const get = async url => { calls.push(url); return { data: Buffer.from('uploaded') }; };
  const result = await readPersonaMedia(input, get);
  assert.equal(result.image.mimeType, 'image/png');
  assert.deepEqual(await readPersonaMedia(message('@테스트 https://127.0.0.1/image'), get), {});
  assert.deepEqual(calls, [input.attachments.get('0').url]);
});

test('WebM previews pass through and animated WebP previews become WebM', async () => {
  const input = { embeds: [{ video: { url: 'https://media.tenor.com/file' } }] };
  const first = await readPersonaMedia(input, async () => ({ data: Buffer.from(animations.webp, 'base64') }));
  assert.equal(first.image.mimeType, 'video/webm');
  const next = await readPersonaMedia(input, async () => ({ data: Buffer.from(first.image.data, 'base64') }));
  assert.deepEqual(next, first);
});

test('MP4 preview conversion cleans up the temporary file on success and failure', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../utils/supaMp4.js'), 'utf8');
  const input = Buffer.from('000000186674797069736f6d', 'hex');
  const output = Buffer.from('1a45dfa3', 'hex');
  let filename;
  let fail = false;
  const context = {
    module: { exports: {} },
    process: { env: { FFMPEG_PATH: 'test-ffmpeg' } },
    require(name) {
      if (name !== 'node:child_process') return require(name);
      return { execFile(command, args, options, callback) {
        assert.equal(command, 'test-ffmpeg');
        filename = args[args.indexOf('-i') + 1];
        assert.deepEqual(fs.readFileSync(filename), input);
        assert.equal(options.maxBuffer, 1024);
        assert.equal(args.at(-2), 'webm');
        callback(fail ? new Error('conversion failed') : null, { stdout: output });
      } };
    },
  };
  vm.runInNewContext(source, context);
  const { mp4ToWebM } = context.module.exports;
  assert.deepEqual(await mp4ToWebM(input, 1024), output);
  assert.equal(fs.existsSync(path.dirname(filename)), false);
  fail = true;
  await assert.rejects(mp4ToWebM(input, 1024), /conversion failed/);
  assert.equal(fs.existsSync(path.dirname(filename)), false);
});
