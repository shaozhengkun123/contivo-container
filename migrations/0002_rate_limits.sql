-- 匿名公开只读的速率限制计数（按窗口桶，D1 持久化，跨 isolate 生效）
-- 桶：pubread:ip:<IP>（每 IP 60/分）与 pubread:global（全体 120/分，防 IP 轮换绕过）
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,   -- Unix 秒，窗口起点
  count INTEGER NOT NULL           -- 本窗口内已计数
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits (window_start);
