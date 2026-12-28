# Discord.js 봇

Discord.js를 사용한 기본적인 디스코드 봇입니다.

## 설치 방법

1. 의존성 설치:
```bash
npm install
```

2. Discord Developer Portal에서 봇 생성:
   - [Discord Developer Portal](https://discord.com/developers/applications)에 접속
   - "New Application" 클릭
   - 봇 이름 입력 후 생성
   - "Bot" 섹션에서 "Add Bot" 클릭
   - 토큰 복사

3. 환경 변수 설정:
   - `.env` 파일을 생성하고 다음 내용 추가:
   ```
   DISCORD_TOKEN=your_discord_bot_token_here
   ```

4. 봇을 서버에 초대:
   - OAuth2 > URL Generator에서 "bot" 스코프 선택
   - 필요한 권한 선택 (Send Messages, Read Message History 등)
   - 생성된 URL로 봇을 서버에 초대

## 실행 방법

개발 모드 (자동 재시작):
```bash
npm run dev
```

프로덕션 모드:
```bash
npm start
```

## 개인용 1:1 메시지 봇

1. `.env`에 `MESSAGE_BOT_TOKEN`(봇 토큰), `MESSAGE_BOT_USER_ID`(본인 Discord 사용자 ID)를 설정합니다.
2. 서버에 본인과 봇만 볼 수 있는 비공개 텍스트 채널을 만들고 `MESSAGE_BOT_JIWOO_CHANNEL_ID`, `MESSAGE_BOT_HARIN_CHANNEL_ID`에 서로 다른 채널 ID를 넣습니다. 하나만 설정해도 됩니다. 이름과 설정은 [bot/messageBotPersona.js](bot/messageBotPersona.js)에서 수정하거나 추가합니다.
3. Discord에서 Message Content Intent를 켜고 채널 보기와 메시지 전송을 허용합니다. 메시지 관리 권한이 있으면 봇이 `...`도 삭제합니다.
4. `GEMINI_API_KEY`를 설정하거나, 비워 두고 기존 `VERTEX_JSON` 설정을 사용합니다.
5. 프로젝트 루트에서 `node bot/messageBot.js`로 실행합니다.

예를 들어 `야`, `뭐해?`, `...`를 각각 전송하면 앞의 두 메시지에 한 번에 답합니다. 공백 없이 마침표 세 개만 보낼 때 요청하며 새 입력이 없으면 건너뜁니다. 답변 생성에 실패하면 `...`로 재시도할 수 있습니다.

- `!clear`는 현재 채널의 대화 기록, 대기 입력, 재시도할 메시지를 초기화합니다. 이전 요청의 남은 답변은 무시하며 Discord에 이미 게시된 메시지는 유지합니다.
- `!logcheck`는 첫 메시지, 마지막 메시지, 메시지 수만 보여 줍니다. 대기 중인 입력도 포함합니다.
- 지정 채널에서 본인이 보낸 텍스트와 명령어는 캐릭터 이름, 채널 ID와 함께 콘솔에 출력됩니다. `!clear`로 이전 콘솔 출력은 삭제되지 않습니다.
- Gemini 요청이 재시도 후에도 실패하면 채널에 HTTP 상태와 API 오류 종류를 표시합니다. 명령어와 오류 안내는 대화에 포함하지 않습니다.

실행 중 쌓인 해당 채널의 전체 대화가 매 요청마다 Gemini에 전달됩니다. 기록은 메모리에만 남아 재시작하면 초기화됩니다. 첨부 파일은 처리하지 않으며 모델이 보낸 미디어 설명은 대괄호로 표시합니다.

## 기본 기능

- `!ping`: 봇이 "Pong!"으로 응답

## 프로젝트 구조

```
discord-bot-new/
├── index.js          # 메인 봇 파일
├── config.js         # 설정 파일
├── package.json      # 프로젝트 의존성
└── README.md        # 프로젝트 설명
```

## 추가 개발

이 기본 뼈대를 바탕으로 원하는 기능을 추가할 수 있습니다:

1. 새로운 명령어 추가
2. 이벤트 핸들러 추가
3. 슬래시 명령어 구현
4. 데이터베이스 연동
5. 음성 채널 기능

## 주의사항

- 봇 토큰을 절대 공개하지 마세요
- `.env` 파일을 `.gitignore`에 추가하세요
- 봇에 필요한 최소한의 권한만 부여하세요 