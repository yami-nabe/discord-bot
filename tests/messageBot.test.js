const assert = require('node:assert/strict');
const test = require('node:test');
const { createMessageHandler, parseReply } = require('../bot/messageBot');

const personas = [
  { channelId: 'a', name: '가', prompt: '첫 번째 프로필' },
  { channelId: 'b', name: '나', prompt: '두 번째 프로필' },
];

function setup(request = async () => '[{"body":"응"}]') {
  const events = [];
  const calls = [];
  const handle = createMessageHandler({
    ownerId: 'owner', personas,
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
  assert.throws(() => createMessageHandler({ ownerId: '1', personas: [personas[0], personas[0]] }), /중복/);
});
