# CLAUDE.md — pr-pipeline

GitHub PR 웹훅 → 큐 → LLM 분류·분석 → 테스트 → Slack 승인 → 커밋 상태 파이프라인.
설계 기준 문서: `docs/intent.md`, `docs/spec.md`(설계), `docs/plan.md`(작업 단위 U0~U12).

## 스택
- Node 24 (`.nvmrc`), TypeScript strict, ESM
- Express, `pg` + 직접 작성한 SQL (ORM 없음), node-pg-migrate(SQL 마이그레이션, `migrations/`)
- Vitest, ESLint(typescript-eslint strictTypeChecked)
- PostgreSQL + Redis: `docker compose up -d`

## 폴더
- `src/routes` — HTTP 입출력만 (요청 파싱·검증, 응답). 비즈니스 판단 금지
- `src/services` — 흐름과 판단, 트랜잭션 경계
- `src/repositories` — SQL. 쿼리는 여기서만
- `src/workers` — BullMQ 워커, 재조정 작업
- `src/cli` — CLI 진입점 (`npm run requeue`, `npm run reconcile`)

## 명령
- `npm run build` / `npm run lint` / `npm test` / `npm run typecheck`
- `npm run migrate:create -- <이름>` / `npm run migrate:up` / `npm run migrate:down`
- `npm test`는 `docker compose up -d`가 필요하다. 테스트는 `TEST_DATABASE_URL`(이름 `*_test`)을 쓰고, 시작할 때 마이그레이션을 전부 롤백했다가 다시 적용한다(`test/global-setup.ts`). 개발 DB는 건드리지 않는다.

## 규칙

1. **완료 규칙**: `npm test`, `npm run lint`, `npm run build`가 모두 통과해야 완료다. 하나라도 실패하면 완료라고 보고하지 않는다.
2. **이미 커밋된 테스트 파일(`*.test.ts`)은 수정 금지.** 새 테스트 파일 추가는 허용한다. 테스트가 틀렸다고 판단되면 고치지 말고 이유와 함께 제안한다. (훅으로 차단됨)
3. **비밀 값·실제 키 커밋 금지.** `.env`는 커밋하지 않고 `.env.example`에는 빈 값 또는 로컬 기본값만 둔다. (커밋 전 검사 훅)
   - 오탐은 줄 단위 허용 주석(`// secret-scan: allow`)으로만 처리하고, 진짜 값에는 쓰지 않는다.
4. **직접 작성하는 SQL — Claude는 SQL을 쓰지 않는다.**
   - 웹훅 멱등 처리 SQL: 알림 기록 저장, 분석 작업 저장, 이전 작업 "밀려남" 처리
   - 상태 전이 SQL: 잠금 → 상태 확인 → 변경
   - 해당 repository 함수는 **시그니처와 `// TODO(직접 작성): ...` 주석만** 두고 본문은 `throw new Error("not implemented")`로 둔다.
   - 그 함수를 검증하는 테스트와 주변 코드(라우터·서비스·트랜잭션 처리)는 작성해도 된다.
5. **spec.md와 다른 설계가 필요하면 코드를 바꾸지 말고 먼저 제안한다.** (무엇이 다른지 / 왜 / 대안 / 대가)
6. **결과 보고·질문·판단 요청은 한국어로 쓴다.** 코드, SQL, 파일 경로, 명령어, 에러 원문은 그대로 둔다.

## 코드 관례
- 상태 기준 데이터는 PostgreSQL. 큐에는 작업 ID(`run-<id>`)만 넣는다.
- 가짜 모드가 기본값(`PIPELINE_MODE=fake`). 외부 연동(GitHub·Slack·LLM)은 인터페이스 + 가짜 구현을 함께 둔다.
- 테스트 파일은 대상 옆에 `src/x.test.ts`로 둔다(spec 5절 이름 규칙과 동일).
- 비밀 값은 `src/config.ts`를 통해서만 읽는다.
