const { readPersonaImage } = require('./supaImage');

function recordMessage(session, entry) {
  const { log, persona } = session;
  const author = entry.role === 'user' ? '나' : persona.name;
  const body = entry.image ? `${entry.text} [이미지]`.trim() : entry.text;
  const line = `${author}: ${body}`;
  if (!log.count) log.first = line;
  log.last = line;
  log.count++;
}

// 캐시를 사용하지 않고 마지막 초기화 이후 실제로 기록한 ID만 대조합니다.
// 명령어, 안내문, 다른 사용자의 메시지는 대화에 추가하지 않습니다.
async function fetchLoggedMessages(channel, entries, session) {
  const found = new Map();
  if (!entries.length) return found;
  if (channel.permissionsFor && !channel.permissionsFor(channel.client.user)?.has('ReadMessageHistory')) {
    throw new Error('메시지 기록 보기 권한이 필요합니다.');
  }

  const ids = new Set(entries.map(entry => entry.id));
  const first = BigInt(entries[0].id);
  let before = BigInt(entries.at(-1).id) + 1n;
  while (!session.cleared && before > first && found.size < ids.size) {
    const page = await channel.messages.fetch({ before: String(before), limit: 100, cache: false });
    if (!page.size) break;
    const previous = before;
    for (const [id, message] of page) {
      if (BigInt(id) < before) before = BigInt(id);
      if (ids.has(id)) found.set(id, message);
    }
    if (before >= previous) throw new Error('이전 메시지를 조회하지 못했습니다.');
    if (page.size < 100) break;
  }
  return found;
}

async function reloadLog(session, channel, pending, download) {
  // 대답을 기다리는 중에 받은 입력은 Discord의 표시 순서와 요청 순서가 다를 수 있습니다.
  const entries = [...session.history, ...session.failed, ...pending];
  entries.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
  const found = await fetchLoggedMessages(channel, entries, session);
  const updated = new Map();
  for (const entry of entries) {
    if (session.cleared) return;
    const message = found.get(entry.id);
    if (!message) continue;
    const text = message.content;
    if (entry.role === 'model') {
      if (text.trim()) updated.set(entry.id, { ...entry, text });
      continue;
    }

    const files = message.attachments;
    const attachmentId = files?.keys().next().value;
    let image;
    if (files?.size) {
      if (files.size === 1 && entry.image && attachmentId === entry.attachmentId) {
        image = entry.image;
      } else {
        const result = await readPersonaImage(files, download);
        if (result.error) throw new Error(result.error);
        image = result.image;
      }
    }
    if (text.trim() || image) updated.set(entry.id, { ...entry, text, image, attachmentId });
  }
  if (session.cleared) return;

  // 조회와 첨부 검증이 모두 끝난 후에만 교체합니다. 마지막 답변이 지워졌다면
  // 답변이 없어진 질문부터 다음 ... 요청에 포함합니다.
  const surviving = list => list.map(entry => updated.get(entry.id)).filter(Boolean);
  const history = surviving(session.history);
  const lastReply = history.findLastIndex(entry => entry.role === 'model');
  const unanswered = history.splice(lastReply + 1);
  const inputs = unanswered.concat(surviving(session.failed), surviving(pending));
  session.history = history;
  session.failed = [];
  pending.length = 0;
  for (const entry of inputs) pending.push(entry);
  session.log = { count: 0 };
  for (const entry of updated.values()) recordMessage(session, entry);
}

module.exports = { recordMessage, reloadLog };
