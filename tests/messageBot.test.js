const assert = require('node:assert/strict');
const test = require('node:test');
const { createMessageHandler, parseReply } = require('../bot/messageBot');

const personas = [
  { channelId: 'a', name: '가', prompt: '첫 번째 프로필' },
  { channelId: 'b', name: '나', prompt: '두 번째 프로필' },
];

function setup(request = async () => '[{"body":"응"}]', download, countTokens = async () => 1234) {
  const events = [];
  const calls = [];
  const handle = createMessageHandler({
    ownerId: 'owner', personas, download, countTokens,
    request: prompt => {
      calls.push(prompt);
      return request(prompt);
    },
    wait: async ms => events.push(ms),
  });
  function post(content, channelId = 'a', overrides = {}) {
    return handle({
      channelId, content, author: { id: 'owner' },
      channel: {
        sendTyping: async () => events.push('typing'),
        send: async payload => events.push(payload.content ?? payload),
      },
      deletable: true,
      delete: async () => events.push('deleted'),
      ...overrides,
    });
  }
  return { post, events, calls };
}

const textOf = turn => turn.parts[0].text;

function photo(name = 'photo.png') {
  return { attachments: new Map([['1', {
    url: `https://cdn.discordapp.com/${name}?signature=private`, name, size: 12,
  }]]) };
}

test('API 키가 있어도 메시지 봇은 Vertex AI만 사용한다', async t => {
  const api = require('../utils/geminiRequest');
  const key = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'unused';
  t.after(() => {
    if (key === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = key;
  });
  const direct = t.mock.method(api, 'sendGeminiRequest', async () => '[]');
  const vertex = t.mock.method(api, 'sendVertexRequest', async () => '[{"body":"확인"}]');
  const counter = t.mock.method(api, 'countVertexTokens', async () => 1234);
  const handle = createMessageHandler({ ownerId: 'owner', personas });
  const message = { author: { id: 'owner' }, channelId: 'a', channel: { send: async () => {} } };
  await handle({ ...message, content: '안녕' });
  await handle({ ...message, content: '!logcheck' });
  await handle({ ...message, content: '...' });
  assert.equal(direct.mock.callCount(), 0);
  assert.equal(vertex.mock.callCount(), 1);
  const [, config, model, instruction] = vertex.mock.calls[0].arguments;
  assert.equal(model, 'gemini-4-neon');
  assert.equal(config.responseMimeType, 'application/json');
  assert.match(instruction.parts[0].text, /delayMs/);
  const [prompt, tokenModel, tokenConfig] = counter.mock.calls[0].arguments;
  assert.equal(tokenModel, model);
  assert.deepEqual(tokenConfig, config);
  assert.deepEqual(prompt.systemInstruction, instruction);
  assert.match(textOf(prompt.contents.at(-1)), /안녕/);
});

test('사진 단독 메시지와 캡션을 순서대로 보관하고 이후 턴에도 원래 위치에서 재사용한다', async t => {
  const logger = t.mock.method(console, 'log', () => {});
  let downloads = 0;
  const { post, events, calls } = setup(undefined, async () => ({ data: Buffer.from('photo' + ++downloads) }));
  await post('', 'a', photo());
  await post('그리고');
  await post('이건 어때?', 'a', photo('other.jpg'));
  await post('!logcheck');
  assert.match(events.at(-1), /3개\n첫 메시지: 나: \[이미지\]\n마지막 메시지: 나: 이건 어때\? \[이미지\]/);
  assert.equal(calls.length, 0);
  await post('...');
  const first = calls[0].contents.at(-1);
  const entries = [{ text: '', image: 1 }, '그리고', { text: '이건 어때?', image: 2 }];
  assert.ok(textOf(first).endsWith(JSON.stringify(entries)));
  assert.deepEqual(first.parts.slice(1), [
    { inlineData: { mimeType: 'image/png', data: Buffer.from('photo1').toString('base64') } },
    { inlineData: { mimeType: 'image/jpeg', data: Buffer.from('photo2').toString('base64') } },
  ]);
  await post('첫 사진 기억나?');
  await post('...');
  const history = calls[1].contents[2];
  assert.deepEqual(JSON.parse(textOf(history)), entries);
  assert.deepEqual(history.parts.slice(1), first.parts.slice(1));
  assert.equal(calls[1].contents.at(-1).parts.length, 1);
  assert.equal(downloads, 2);
  assert.doesNotMatch(JSON.stringify(calls), /signature|photo\.png|other\.jpg/);
  assert.doesNotMatch(JSON.stringify(logger.mock.calls.map(c => c.arguments)), /signature|cGhvdG8/);
  await post('다른 대화', 'b');
  await post('...', 'b');
  await post('!clear');
  await post('초기화 후');
  await post('...');
  assert.doesNotMatch(JSON.stringify(calls.slice(2)), /inlineData/);
});

test('다운로드 중 도착한 전송 신호는 해당 사진까지만 포함하고 초기화는 즉시 적용한다', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { post, calls } = setup(undefined, () => pending);
  const image = post('사진', 'a', photo());
  const trigger = post('...');
  const next = post('다음 입력');
  const other = post('', 'b', photo());
  const cancelled = post('...', 'b');
  await post('!clear', 'b');
  assert.equal(calls.length, 0);
  finish({ data: Buffer.from('image') });
  await Promise.all([image, trigger, next, other, cancelled]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].contents.at(-1).parts[1].inlineData);
  assert.doesNotMatch(JSON.stringify(calls[0]), /다음 입력/);
  await post('...');
  assert.match(textOf(calls[1].contents.at(-1)), /다음 입력/);
});

test('첨부 오류는 기록하지 않고 Vertex 오류로 재시도할 때는 사진을 유지한다', async t => {
  t.mock.method(console, 'error', () => {});
  let attempts = 0;
  let downloads = 0;
  const { post, calls, events } = setup(async () => {
    if (++attempts === 1) throw new Error('failure');
    return '[{"body":"응"}]';
  }, async () => ({ data: Buffer.from(String(++downloads)) }));
  await post('지원 안 됨', 'a', photo('bad.txt'));
  assert.match(events.at(-1), /이미지 파일/);
  await post('...');
  assert.equal(calls.length, 0);
  await post('!logcheck');
  assert.match(events.at(-1), /0개/);
  await post('', 'a', photo());
  await post('...');
  await post('...');
  assert.equal(downloads, 1);
  assert.deepEqual(calls[0].contents.at(-1).parts[1], calls[1].contents.at(-1).parts[1]);
  assert.equal(calls[1].contents.length, 3);
});

test('!logcheck는 대기 입력까지 세고 첫 메시지와 마지막 메시지만 표시한다', async () => {
  const { post, calls, events } = setup(async () => '[{"body":"응"},{"body":"왜?"}]');
  await post('!logcheck');
  assert.match(events.at(-1), /0개/);
  await post('야');
  await post('뭐해?');
  await post('...');
  await post('잠깐');
  await post('!logcheck');
  assert.equal(events.at(-1), '```\n현재 로그 메시지 수: 5개\n첫 메시지: 나: 야\n마지막 메시지: 나: 잠깐\n현재 입력 토큰 수: 1,234개\n```');
  assert.equal(calls.length, 1);
  await post('...');
  assert.doesNotMatch(JSON.stringify(calls[1]), /!logcheck|전체 로그/);
});

test('토큰 조회에 페르소나, 이전 사진과 답변, 재시도할 입력, 현재 입력을 한 번씩 포함한다', async t => {
  t.mock.method(console, 'error', () => {});
  let prompt, attempts = 0;
  const { post, calls } = setup(async () => {
    if (++attempts === 2) throw new Error('test');
    return '[{"body":"사진 답변"}]';
  }, async () => ({ data: Buffer.from('photo') }), async input => { prompt = input; return 512; });
  await post('사진 설명', 'a', photo());
  await post('...');
  await post('재시도할 내용');
  await post('...');
  await post('추가 입력');
  await post('!logcheck');
  assert.equal(calls.length, 2);
  assert.match(textOf(prompt.contents[0]), /첫 번째 프로필/);
  assert.equal(prompt.contents[2].parts[1].inlineData.data, Buffer.from('photo').toString('base64'));
  assert.match(textOf(prompt.contents[3]), /사진 답변/);
  assert.ok(textOf(prompt.contents[4]).endsWith('["재시도할 내용","추가 입력"]'));
  assert.doesNotMatch(JSON.stringify(prompt), /!logcheck/);
  await post('...');
  assert.ok(textOf(calls[2].contents.at(-1)).endsWith('["재시도할 내용","추가 입력"]'));
});

test('토큰 조회 실패 시 코드 블록을 유지하고 오류 본문 대신 종류만 보낸다', async () => {
  const { post, events } = setup(undefined, undefined, async () => {
    throw Object.assign(new Error('비밀'), { httpStatus: 403 });
  });
  await post('내용 ``` 코드');
  await post('!logcheck');
  const report = events.at(-1);
  assert.equal(report.match(/```/g).length, 2);
  assert.match(report, /첫 메시지: 나: 내용/);
  assert.match(report, /현재 입력 토큰 수: 조회 실패.*403/);
  assert.doesNotMatch(report, /비밀/);
});

test('토큰 조회 중에 새 입력을 받으며 초기화된 채널에 이전 조회 결과를 보내지 않는다', async () => {
  let complete, started;
  const ready = new Promise(resolve => { started = resolve; });
  const { post, events } = setup(undefined, undefined, () => new Promise(resolve => {
    complete = resolve;
    started();
  }));
  await post('이전 입력');
  const report = post('!logcheck');
  await ready;
  await post('새 입력');
  await post('!clear');
  complete(777);
  await report;
  assert.match(events.at(-1), /초기화/);
  assert.doesNotMatch(events.join(' '), /777|이전 입력/);
});

test('긴 로그도 파일 첨부 없이 멘션을 차단한 요약만 보낸다', async () => {
  const { post } = setup();
  const body = '@everyone' + '가'.repeat(1900);
  await post(body);
  await post('끝');
  let report;
  await post('!logcheck', 'a', { channel: { send: async data => { report = data; } } });
  assert.ok(report.content.length <= 2000);
  assert.deepEqual(report.allowedMentions.parse, []);
  assert.equal(report.files, undefined);
  assert.match(report.content, /…\n마지막 메시지: 나: 끝\n현재 입력 토큰 수:/);
});

test('지정 채널에서 본인이 보낸 메시지와 명령어만 콘솔에 기록한다', async t => {
  const logger = t.mock.method(console, 'log', () => {});
  const { post } = setup();
  await post('타인', 'a', { author: { id: 'other' } });
  await post('봇', 'a', { author: { id: 'owner', bot: true } });
  await post('다른 채널', 'unknown');
  await post('안녕');
  await post('...');
  await post('!logcheck', 'b');
  assert.deepEqual(logger.mock.calls.map(call => call.arguments), [
    ['[messageBot][가][a] 나:', '안녕'],
    ['[messageBot][가][a] 나:', '...'],
    ['[messageBot][나][b] 나:', '!logcheck'],
  ]);
});

test('!clear는 해당 채널만 초기화하고 진행 중인 응답 및 대기 요청을 무효화한다', async () => {
  let resolveOld;
  const old = new Promise(resolve => { resolveOld = resolve; });
  const { post, calls, events } = setup(prompt =>
    textOf(prompt.contents.at(-1)).includes('이전') ? old : '[{"body":"새 답"}]'
  );
  await post('다른 채널', 'b');
  await post('이전');
  const first = post('...');
  await post('대기 요청');
  const second = post('...');
  await post('전송 전');
  await post('!clear');
  await post('!logcheck');
  assert.match(events.at(-1), /0개/);
  await post('새 입력');
  await post('...');
  assert.equal(events.at(-1), '새 답');
  resolveOld('[{"body":"늦은 응답"}]');
  await Promise.all([first, second]);
  assert.equal(calls.length, 2);
  assert.ok(!events.includes('늦은 응답'));
  assert.doesNotMatch(JSON.stringify(calls[1]), /이전|대기 요청|전송 전|!clear/);
  await post('!logcheck', 'b');
  assert.match(events.at(-1), /다른 채널/);
});

test('말풍선 지연 중 초기화하면 남은 메시지를 보내지 않는다', async () => {
  const sent = [];
  const channel = {
    send: async payload => sent.push(payload.content ?? payload),
    sendTyping: async () => {},
  };
  const post = content => handle({ content, channel, channelId: 'a', author: { id: 'owner' } });
  const handle = createMessageHandler({
    ownerId: 'owner', personas,
    countTokens: async () => 100,
    request: async () => '[{"body":"하나"},{"body":"둘","delayMs":100}]',
    wait: () => post('!clear'),
  });
  await post('시작');
  await post('...');
  await post('!logcheck');
  assert.equal(sent[0], '하나');
  assert.ok(!sent.includes('둘'));
  assert.match(sent.at(-1), /0개/);
});

test('API 오류 종류만 알리고 실패한 입력도 초기화한다', async t => {
  t.mock.method(console, 'error', () => {});
  const { post, calls, events } = setup(async () => {
    throw Object.assign(new Error('key=비밀'), { httpStatus: 429, apiStatus: 'RESOURCE_EXHAUSTED' });
  });
  await post('질문');
  await post('...');
  assert.match(events.at(-1), /Vertex AI API 오류.*429.*RESOURCE_EXHAUSTED.*요청 한도 초과/);
  assert.doesNotMatch(events.at(-1), /비밀/);
  await post('!logcheck');
  assert.match(events.at(-1), /1개/);
  assert.doesNotMatch(events.at(-1), /RESOURCE_EXHAUSTED/);
  await post('!clear');
  await post('...');
  assert.equal(calls.length, 1);
});

test('본인과 지정된 채널만 허용하며 정확한 ... 단독 입력에서 한 번 요청한다', async () => {
  const { post, events, calls } = setup();
  await post('무시', 'a', { author: { id: 'other' } });
  await post('...', 'a', { author: { id: 'owner', bot: true } });
  await post('...', 'unknown');
  await post('...');
  await post('야');
  await post('뭐해?');
  await post('... ');
  await post('…');
  assert.equal(calls.length, 0);
  await post('...');
  await post('...');
  assert.deepEqual(events, ['deleted', 'deleted', '응', 'deleted']);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].systemInstruction.parts[0].text.includes('delayMs'));
  assert.deepEqual(calls[0].contents.map(t => t.role), ['user', 'model', 'user']);
  assert.ok(textOf(calls[0].contents.at(-1)).endsWith('["야","뭐해?","... ","…"]'));
});

test('같은 채널의 요청은 순서대로 처리하고 다른 채널은 기다리지 않는다', async () => {
  let resolveFirst;
  const firstReply = new Promise(resolve => { resolveFirst = resolve; });
  const { post, calls, events } = setup(prompt =>
    textOf(prompt.contents.at(-1)).endsWith('["처음"]') ? firstReply : '[{"body":"완료"}]'
  );
  await post('처음');
  const first = post('...');
  await post('다음');
  const second = post('...');
  await post('아직 보내지 않음');
  await post('별도', 'b');
  await post('...', 'b', { deletable: false });
  assert.equal(calls.length, 2);
  assert.match(textOf(calls[1].contents[0]), /두 번째 프로필/);
  assert.doesNotMatch(JSON.stringify(calls[1]), /처음|다음|첫 번째 프로필/);
  resolveFirst('[{"body":"첫 답","delayMs":999},{"body":"둘째 답","delayMs":800}]');
  await Promise.all([first, second]);
  assert.deepEqual(events, ['deleted', 'deleted', '완료', '첫 답', 'typing', 800, '둘째 답', '완료']);
  const history = calls[2].contents;
  assert.deepEqual(history.map(t => t.role), ['user', 'model', 'user', 'model', 'user']);
  assert.deepEqual(JSON.parse(textOf(history[2])), ['처음']);
  assert.deepEqual(JSON.parse(textOf(history[3])), [{ body: '첫 답', delayMs: 0 }, { body: '둘째 답', delayMs: 800 }]);
  assert.ok(textOf(history[4]).endsWith('["다음"]'));
  assert.doesNotMatch(JSON.stringify(history), /아직 보내지 않음|별도/);
});

test('코드 블록, 앞뒤 설명, 괄호, 개행, 미디어, 잘린 배열과 잘못된 지연값을 처리한다', () => {
  const items = [
    null, {}, { body: '  ' }, { body: '괄호 ] " [ }', delayMs: 1111 },
    { body: '첫 줄\\n둘째 줄', delayMs: -1 },
    { media: { description: '바다 사진' }, delayMs: 99999 },
  ];
  assert.deepEqual(parseReply('설명 [참고] \n```json\n' + JSON.stringify(items) + '\n``` 끝 [1]'), [
    { body: '괄호 ] " [ }', delayMs: 0 },
    { body: '첫 줄\n둘째 줄', delayMs: 0 },
    { body: '[바다 사진]', delayMs: 10000 },
  ]);
  assert.deepEqual(parseReply('앞 [{"body":"a\nb"},{"body":"c"}, 잘림'), [
    { body: 'a\nb', delayMs: 0 }, { body: 'c', delayMs: 0 },
  ]);
  assert.throws(() => parseReply('설명뿐 [null,{}]'), /메시지/);
});

test('삭제 실패는 무시하고 파싱 실패 시 기존 입력을 한 번만 재시도한다', async t => {
  t.mock.method(console, 'error', () => {});
  let attempt = 0;
  const { post, calls, events } = setup(async () => ++attempt === 1 ? '잘못된 출력' : '[{"body":"성공"}]');
  await post('남겨둬');
  await post('...', 'a', { delete: async () => { throw new Error('삭제 권한 없음'); } });
  await Promise.all([post('...'), post('...')]);
  assert.equal(calls.length, 2);
  assert.ok(textOf(calls[1].contents.at(-1)).endsWith('["남겨둬"]'));
  assert.ok(!events.includes('잘못된 출력'));
  assert.equal(events.at(-1), '성공');
});

test('긴 답변 도중 Discord 전송이 실패하면 실제로 전송된 부분만 기억한다', async t => {
  t.mock.method(console, 'error', () => {});
  const body = '가'.repeat(1999) + '🎵끝';
  const { post, calls } = setup(async () => JSON.stringify([{ body }]));
  const sent = [];
  await post('길게');
  await post('...', 'a', {
    channel: { send: async payload => {
      sent.push(payload);
      if (sent.length === 2) throw new Error('전송 실패');
    } },
  });
  assert.equal(sent[0].content, '가'.repeat(1999));
  assert.deepEqual(sent[0].allowedMentions.parse, []);
  assert.equal(sent[1].content, '🎵끝');
  await post('계속');
  await post('...');
  assert.equal(JSON.parse(textOf(calls[1].contents[3]))[0].body, sent[0].content);
  assert.ok(textOf(calls[1].contents[4]).endsWith('["계속"]'));
});

test('사용자나 채널 설정이 없거나 중복된 경우 시작하지 않는다', () => {
  assert.throws(() => createMessageHandler({ personas }), /USER_ID/);
  assert.throws(() => createMessageHandler({ ownerId: '1', personas: [] }), /채널/);
  assert.throws(() => createMessageHandler({ ownerId: '1', personas: [{ name: '가', channelId: 123 }] }), /channelId.*문자열/);
  assert.throws(() => createMessageHandler({ ownerId: '1', personas: [personas[0], personas[0]] }), /중복/);
});
