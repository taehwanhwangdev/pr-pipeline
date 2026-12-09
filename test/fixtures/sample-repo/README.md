# sample-repo

pr-pipeline 테스트 실행 단계(spec 5절)가 쓰는 작은 저장소. 루트 vitest·tsc·eslint 대상에서 빠져 있다.

| 파일 | 테스트 | 용도 |
|---|---|---|
| `src/math.ts` | `src/math.test.ts` | 통과 |
| `src/strings.ts` | `src/strings.test.ts` | 통과 |
| `src/discount.ts` | `src/discount.test.ts` | **일부러 실패** |
| `src/slow.ts` | `src/slow.test.ts` | **오래 걸림**(약 3초) — 시간 초과 확인용 |
| `src/constants.ts` | 없음 | 테스트 없는 파일 |

Node 24의 타입 제거(type stripping)로 `.ts`를 그대로 실행하므로 import에 `.ts` 확장자를 쓴다.
