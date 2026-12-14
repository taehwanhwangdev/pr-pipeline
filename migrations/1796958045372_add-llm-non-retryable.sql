-- Up Migration

-- 실패 사유에 'llm_non_retryable' 추가 (spec 4절 재시도 표: 400·401·403·입력 초과·사용·결제 한도 초과는 재시도 없이 실패).
ALTER TABLE pipeline_runs
  DROP CONSTRAINT pipeline_runs_failure_reason_check,
  ADD CONSTRAINT pipeline_runs_failure_reason_check
    CHECK (failure_reason IN ('timeout', 'retry_exhausted', 'llm_non_retryable'));

-- Down Migration

-- 이전 CHECK에 없는 값은 되돌릴 곳이 없으므로 NULL로 지운다(원인은 run_attempts.error_kind에 남아 있다).
UPDATE pipeline_runs SET failure_reason = NULL WHERE failure_reason = 'llm_non_retryable';

ALTER TABLE pipeline_runs
  DROP CONSTRAINT pipeline_runs_failure_reason_check,
  ADD CONSTRAINT pipeline_runs_failure_reason_check
    CHECK (failure_reason IN ('timeout', 'retry_exhausted'));
