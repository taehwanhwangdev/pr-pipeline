# 실제 모드 실행 순서 (U11)

녹화할 때만 켜고, 끝나면 바로 끈다(spec 7절: 터널이 열려 있는 동안은 외부 요청이 LLM 비용을 쓸 수 있다).

- 터널: cloudflared 임시 터널(`cloudflared tunnel --url`). 계정·설정 파일 없이 실행할 때마다 새 주소가 나온다.
- smee는 쓰지 않는다: 본문을 다시 직렬화해서 서명이 깨질 위험이 있다(smee.io #78, smee-client #454).
- `gh webhook forward`는 쓰지 않는다: 이 계정에 기능이 열려 있지 않다.

## 처음 한 번

- `brew install cloudflared`

## 켜기

1. 인프라: `docker compose up -d` → `npm run migrate:up`
2. `.env`에서 `PIPELINE_MODE=real` 확인 → `npm run preflight -- <owner/샘플저장소>` 결과가 모두 `[성공]`인지 확인
3. 터미널 A (서버): `npm run server`
4. 터미널 B (워커, Slack Socket Mode 포함): `npm run worker`
5. 터미널 C (터널): `cloudflared tunnel --url http://localhost:3000`
   - 출력에 나온 `https://<임의 이름>.trycloudflare.com` 주소를 확인한다.
   - `429 Too Many Requests`로 주소를 못 받으면 잠시 뒤 다시 실행한다.
6. 샘플 저장소 웹훅을 매번 새로 만든다 (Settings → Webhooks → Add webhook)
   - Payload URL: 터널 주소 + `/webhooks/github`
   - Content type: `application/json`
   - Secret: `.env`의 `GITHUB_WEBHOOK_SECRET`을 화면에 띄우지 않고 복사해 붙여 넣는다
     `grep '^GITHUB_WEBHOOK_SECRET=' .env | cut -d= -f2- | tr -d '\n' | pbcopy`
   - 이벤트: "Let me select individual events" → **Pull requests만**
7. 샘플 PR을 열거나 push → 서버 로그에 202, Slack 승인 채널에 메시지가 오는지 확인

## 다시 보내기

- 같은 전달의 Redeliver는 알림 기록 멱등 처리(같은 delivery ID) 때문에 무시된다.
- 새 이벤트가 필요하면 PR을 Close → Reopen 하거나 새 커밋을 push한다.

## 끄기 (녹화가 끝나면 바로, 이 순서로)

1. 샘플 저장소 Settings → Webhooks에서 이번에 만든 웹훅 삭제
   - 확인: `gh api repos/<owner/샘플저장소>/hooks --jq '.[].id'` 결과가 비어 있어야 한다
2. 터미널 C에서 Ctrl+C로 터널 종료
3. 워커(터미널 B), 서버(터미널 A) 순서로 Ctrl+C
4. `.env`의 `PIPELINE_MODE=fake`로 되돌림
5. 녹화 후 키 재발급(spec 7절): `GITHUB_TOKEN`, `OPENAI_API_KEY`, Slack 토큰(`SLACK_APP_TOKEN`·`SLACK_BOT_TOKEN`), `GITHUB_WEBHOOK_SECRET`
6. 필요하면 `docker compose stop`

## 주의 사항

- 터널 주소와 비밀 값은 녹화·캡처에 나오지 않게 한다: cloudflared 출력 화면, 웹훅 설정 화면(Payload URL·Secret), Recent Deliveries 화면은 녹화를 멈추거나 가린 뒤 다룬다.
- 터널 주소를 아는 사람은 누구나 요청을 보낼 수 있다. 서명 검증으로 막히지만, 녹화가 끝나면 웹훅 삭제와 터널 종료를 바로 한다.
