-- 保留原有 15 分钟行为。在线与历史回放使用同一列。
ALTER TABLE signal_pools
    ADD COLUMN IF NOT EXISTS cooldown_seconds integer NOT NULL DEFAULT 900
    CHECK (cooldown_seconds BETWEEN 0 AND 86400);
