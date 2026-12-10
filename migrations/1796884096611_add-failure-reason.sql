-- Up Migration

-- 실패 사유 (spec 2절: "실패"는 시스템 오류에만 쓴다 — 재시도 상한 초과 / 멈춘 작업 시간 초과).
-- 실패가 아닌 작업은 NULL. 수동 재처리(실패 → 대기)에서 NULL로 지운다.
ALTER TABLE pipeline_runs
  ADD COLUMN failure_reason text NULL,
  ADD CONSTRAINT pipeline_runs_failure_reason_check
    CHECK (failure_reason IN ('timeout', 'retry_exhausted'));

-- Down Migration

ALTER TABLE pipeline_runs DROP COLUMN failure_reason;
