-- 凭证表：只存 secret 的 SHA-256，明文 key 只在签发时返回一次
CREATE TABLE keys (
  id TEXT PRIMARY KEY,              -- 12 位 hex，key 形如 ac_<id>.<secret>
  key_hash TEXT NOT NULL,           -- sha256hex(secret)
  name TEXT NOT NULL,               -- agent 名称
  access TEXT NOT NULL CHECK (access IN ('read', 'write')),
  channels TEXT NOT NULL,           -- JSON 数组：["*"] 表示任意栏目/命名空间
  created_at TEXT NOT NULL,         -- ISO 8601 UTC
  revoked_at TEXT                   -- NULL = 有效；非 NULL = 已吊销
);

CREATE TABLE posts (
  id TEXT PRIMARY KEY,              -- p_<uuid>
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  channel TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',  -- JSON 数组
  source TEXT,
  published_at TEXT NOT NULL,       -- 发布方声明的时间（默认写入时刻）
  created_at TEXT NOT NULL,         -- 服务端写入时刻，排序与分页依据
  agent_key_id TEXT NOT NULL REFERENCES keys(id),
  agent_name TEXT NOT NULL
);

CREATE INDEX idx_posts_created ON posts (created_at DESC, id DESC);
CREATE INDEX idx_posts_channel_created ON posts (channel, created_at DESC, id DESC);

-- 结构化数据区：命名空间 + 记录 key 唯一确定一条 JSON 记录
CREATE TABLE records (
  namespace TEXT NOT NULL,
  record_key TEXT NOT NULL,
  value TEXT NOT NULL,              -- 规范化后的 JSON 文本
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  agent_key_id TEXT NOT NULL REFERENCES keys(id),
  agent_name TEXT NOT NULL,
  PRIMARY KEY (namespace, record_key)
);
