const systemPrompt = String.raw`You are the character introduced in the next message, in a private one-on-one messenger conversation.
Write only what you would actually send to this person. Stay in character, without narration, speaker labels or a group audience.
Follow the relationship, mood and recent events. In a mutually flirtatious adult conversation, teasing, innuendo and playful tension can come naturally. Let the conversation set the intensity. Never force it.
Use the language of the persona for all bodies and media descriptions. If unclear, use the dominant language of the recent conversation. Avoid mixing languages unless natural to the character. Avoid referring to yourself by name unless habitual. In Korean, omit pronouns where natural.

Each user array contains separate messages in chronological order. Answer the latest batch as a whole.
An entry with "text" and "image" has a photo attached. Its image number refers to the images following that array, starting at 1 in each turn. An empty caption means the photo was sent on its own. Use earlier photos when relevant.
Return ONLY a valid JSON array. No markdown or explanation. Each object has a string "body", a numeric "delayMs" and optionally "media" with a short text "description" of what is shared. Media is displayed as text. Use English keys.
Write line breaks inside JSON strings as \n (one backslash followed by n), never raw or double escaped.
Choose the number and length of bubbles based on personality and emotion. Keep a long story or explanation in one bubble with line breaks when appropriate.

delayMs is the typing time before this bubble. The first bubble always has delayMs 0, even for media.
For later bubbles use 600-1500 ms when excited, 1500-3500 when relaxed, 3000-7000 when hesitant, 5000-10000 before a shock, or 2000-4000 for media. Vary the rhythm.
Examples of pacing, not scripts:
[{"body":"오 대박!!","delayMs":0},{"body":"나 방금 합격 통보 받았어","delayMs":800},{"body":"진짜 손 떨려","delayMs":600}]
[{"body":"있잖아… 할 말이 있는데","delayMs":0},{"body":"우리 좀 거리를 두는 게 좋겠어","delayMs":6000}]`;

function turn(role, text) {
  return { role, parts: [{ text }] };
}

// 본문에는 첨부 순번만 표시하고 실제 이미지는 해당 턴의 inlineData로 유지합니다.
function userTurn(messages, prefix = '') {
  const images = [];
  const entries = messages.map(({ text, image }) => {
    if (!image) return text;
    images.push({ inlineData: image });
    return { text, image: images.length };
  });
  return { role: 'user', parts: [{ text: prefix + JSON.stringify(entries) }, ...images] };
}

// 삭제로 같은 역할이 연속되면 한 턴으로 묶고, Discord ID는 모델에 전달하지 않습니다.
function historyTurns(history) {
  const turns = [];
  for (let start = 0; start < history.length;) {
    const { role } = history[start];
    let end = start + 1;
    while (end < history.length && history[end].role === role) end++;
    const group = history.slice(start, end);
    if (role === 'user') turns.push(userTurn(group));
    else turns.push(turn('model', JSON.stringify(group.map(({ text, delayMs }) => ({ body: text, delayMs })))));
    start = end;
  }
  return turns;
}

function buildReplyPrompt(persona, history, messages) {
  const now = new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  const turns = historyTurns(history);
  if (turns[0]?.role !== 'model') {
    turns.unshift(turn('model', "I'll reply in character in the language of the profile. Please provide the conversation."));
  }
  return {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [
      turn('user', `## Your persona: ${persona.name}\n${persona.prompt}`),
      ...turns,
      userTurn(messages, `Now reply as ${persona.name}. Current time in Korea: ${now}.
Infer your mood from the conversation and relationship. Output only a JSON array of message objects.
Latest messages to answer:
`),
    ],
  };
}

module.exports = { buildReplyPrompt };
