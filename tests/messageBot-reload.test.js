const assert = require('node:assert/strict');
const test = require('node:test');
const { createMessageHandler } = require('../bot/messageBot');

function setup(t, { request, download } = {}) {
  t.mock.method(console, 'log', () => {});
  const calls = [], sent = [], deleted = [], reactions = [], fetches = [];
  const rows = new Map();
  let next = 1000000000000000000n;
  function add(content, attachments = new Map()) {
    const row = { id: String(next++), content, attachments };
    rows.set(row.id, row);
    return row;
  }
  const channel = {
    messages: {
      async fetch(options) {
        fetches.push(options);
        const { before, limit } = options;
        return new Map([...rows].reverse().filter(([id]) => BigInt(id) < BigInt(before)).slice(0, limit));
      },
      async react(id, emoji) { reactions.push([id, emoji]); },
    },
    async send(data) {
      const row = add(data.content ?? data);
      sent.push(row);
      return row;
    },
  };
  const handle = createMessageHandler({
    ownerId: 'owner', personas: [{ channelId: 'a', name: '가', prompt: '설정' }],
    countTokens: async () => 4321,
    download,
    request: async prompt => {
      calls.push(prompt.contents);
      return request ? request() : '[{"body":"답변"}]';
    },
  });
  function post(content, attachments) {
    const row = add(content, attachments);
    return handle({
      ...row, channel, channelId: 'a', author: { id: 'owner' }, deletable: true,
      delete: async () => { deleted.push(row.content); rows.delete(row.id); },
    }).then(() => row);
  }
  return { post, rows, sent, deleted, calls, reactions, fetches, channel };
}

test('명령어는 지우고 실제 요청에 포함된 마지막 입력에만 체크한다', async t => {
  const { post, deleted, calls, reactions, sent } = setup(t);
  await post('!clear');
  await post('...');
  await post('첫 입력');
  const last = await post('마지막 입력');
  await post('!logcheck');
  await post('!reload');
  assert.equal(sent.length, 3);
  for (const row of sent) assert.match(row.content, /^```\n[\s\S]+\n```$/);
  await post('...');
  assert.equal(sent.at(-1).content, '답변');
  assert.deepEqual(deleted, ['!clear', '...', '!logcheck', '!reload', '...']);
  assert.deepEqual(reactions, [[last.id, '✅']]);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /!reload|!logcheck|!clear|현재 로그/);
});

test('초기화 이후 중복 본문도 ID로 대조하고 수정과 삭제를 로그 및 다음 요청에 반영한다', async t => {
  const { post, rows, sent, calls, reactions } = setup(t, {
    request: () => '[{"body":"삭제할 답"},{"body":"원래 답"}]',
  });
  await post('초기화 전');
  await post('!clear');
  const first = await post('중복');
  const second = await post('중복');
  await post('...');
  const [remove, edit] = sent.slice(-2);
  const pending = await post('원래 질문');
  const drop = await post('제거할 질문');
  first.content = '수정한 첫 입력';
  rows.delete(second.id);
  rows.delete(remove.id);
  edit.content = '수정한 답';
  pending.content = '수정한 질문';
  rows.delete(drop.id);
  await post('!reload');
  await post('!logcheck');
  assert.equal(sent.at(-1).content, '```\n현재 로그 메시지 수: 3개\n첫 메시지: 나: 수정한 첫 입력\n마지막 메시지: 나: 수정한 질문\n현재 입력 토큰 수: 4,321개\n```');
  await post('...');
  assert.deepEqual(reactions.at(-1), [pending.id, '✅']);
  const history = calls.at(-1);
  assert.deepEqual(JSON.parse(history[2].parts[0].text), ['수정한 첫 입력']);
  assert.deepEqual(JSON.parse(history[3].parts[0].text), [{ body: '수정한 답', delayMs: 0 }]);
  assert.ok(history[4].parts[0].text.endsWith('["수정한 질문"]'));
  assert.doesNotMatch(JSON.stringify(history), /초기화 전|중복|삭제할 답|원래|제거할 질문|현재 로그/);
});

test('100개를 넘는 기록을 갱신하고 마지막 답변 삭제 시 질문을 다시 보낼 수 있다', async t => {
  const { post, fetches, rows, sent, calls } = setup(t);
  const first = await post('첫 줄');
  for (let i = 0; i < 103; i++) await post(String(i));
  await post('...');
  first.content = '갱신된 줄';
  rows.delete(sent.at(-1).id);
  await post('!reload');
  assert.equal(fetches.length, 2);
  assert.ok(fetches.every(f => !f.cache && f.limit === 100));
  await post('...');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].length, 3);
  assert.match(calls[1].at(-1).parts[0].text, /갱신된 줄/);
});

test('사진은 첨부 ID가 바뀐 경우만 다시 읽고 제거한 사진은 다음 요청에서 뺀다', async t => {
  let reads = 0;
  const { post, calls, reactions } = setup(t, {
    download: async () => ({ data: Buffer.from(String(++reads)) }),
  });
  const file = id => new Map([[id, { name: 'a.png', size: 10, url: 'mock' }]]);
  const picture = await post('', file('1'));
  await post('...');
  assert.deepEqual(reactions, [[picture.id, '✅']]);
  picture.content = '수정한 설명';
  await post('!reload');
  assert.equal(reads, 1);
  picture.attachments = file('2');
  await post('!reload');
  await post('두 번째');
  await post('...');
  assert.equal(reads, 2);
  assert.equal(calls[1][2].parts[1].inlineData.data, Buffer.from('2').toString('base64'));
  picture.attachments.clear();
  await post('!reload');
  await post('세 번째');
  await post('...');
  assert.doesNotMatch(JSON.stringify(calls[2]), /inlineData/);
  assert.match(calls[2][2].parts[0].text, /수정한 설명/);
});

test('조회 권한이 없으면 기존 내용을 유지하며 체크 실패로 요청이 막히지 않는다', async t => {
  t.mock.method(console, 'warn', () => {});
  const { post, channel, calls, sent } = setup(t);
  await post('기존 입력');
  channel.client = { user: {} };
  channel.permissionsFor = () => ({ has: () => false });
  channel.messages.react = async () => { throw new Error('No permission'); };
  await post('!reload');
  assert.match(sent.at(-1).content, /기존 로그를 유지/);
  await post('...');
  assert.match(calls[0].at(-1).parts[0].text, /기존 입력/);
});

test('답변 중 갱신은 기존 답변을 기다리고 이후 입력과 전송 신호를 보존한다', async t => {
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const { post, calls } = setup(t, { request: () => response });
  const first = await post('첫 내용');
  const trigger = post('...');
  const pending = await post('두 번째');
  first.content = '첫 내용 수정';
  pending.content = '두 번째 수정';
  const reload = post('!reload');
  const next = post('세 번째');
  const another = post('...');
  finish('[{"body":"나중에 온 답"}]');
  await Promise.all([trigger, reload, next, another]);
  assert.equal(calls.length, 2);
  assert.match(calls[1][2].parts[0].text, /첫 내용 수정/);
  assert.match(calls[1][3].parts[0].text, /나중에 온 답/);
  assert.ok(calls[1].at(-1).parts[0].text.endsWith('["두 번째 수정","세 번째"]'));
});

test('갱신 도중 초기화하면 이전 조회가 끝나도 새 로그에 반영되지 않는다', async t => {
  const { post, channel, sent } = setup(t);
  const row = await post('지워질 입력');
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  channel.messages.fetch = () => new Promise(resolve => { finish = resolve; started(); });
  const reload = post('!reload');
  await ready;
  await post('!clear');
  await post('새로 입력');
  finish(new Map([[row.id, row]]));
  await reload;
  await post('!logcheck');
  assert.equal(sent.at(-1).content, '```\n현재 로그 메시지 수: 1개\n첫 메시지: 나: 새로 입력\n마지막 메시지: 나: 새로 입력\n현재 입력 토큰 수: 4,321개\n```');
});
