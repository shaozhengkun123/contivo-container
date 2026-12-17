// contivo-container：面向 agent/bot 的内容容器（Cloudflare Workers + D1）
// 接口说明见 API.md（同时通过 GET /API.md 对外提供）。

import API_DOC from '../API.md';
import SERVER_JSON from '../server.json';

const enc = new TextEncoder();
const SERVICE_VERSION = '0.5.0';
// 对外公开的规范域名（旧 workers.dev 地址保留可用，但可发现文件统一指向这里）
const PUBLIC_ORIGIN = 'https://contivo-container.supersubject.ai';

const LIMITS = {
  requestBytes: 128 * 1024,
  recordBytes: 64 * 1024,
  nameMax: 64,
  titleMax: 200,
  bodyMax: 20000,
  tagsMax: 20,
  tagMax: 50,
  sourceMax: 1000,
  listDefault: 20,
  listMax: 100,
  publicReadPerMinute: 60,
  publicReadGlobalPerMinute: 120,
};

const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RECORD_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const KEY_RE = /^ac_([0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

// ---------- errors & responses ----------

class HttpError extends Error {
  constructor(status, code, message, details, headers) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

function fail(status, code, message, details, headers) {
  throw new HttpError(status, code, message, details, headers);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function methodNotAllowed(allow) {
  fail(405, 'method_not_allowed', `Method not allowed; allowed: ${allow}`, undefined, { allow });
}

// ---------- crypto helpers ----------

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(text));
  let out = '';
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, '0');
  return out;
}

function base64Url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- auth ----------

async function requireAgent(request, env) {
  const header = (request.headers.get('authorization') || '').trim();
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  if (!m) fail(401, 'unauthorized', 'Missing Authorization: Bearer <key> header');
  const km = KEY_RE.exec(m[1]);
  if (!km) fail(401, 'unauthorized', 'Malformed API key');
  const [, keyId, secret] = km;

  const row = await env.DB.prepare(
    'SELECT id, key_hash, name, access, channels, created_at, revoked_at FROM keys WHERE id = ?'
  ).bind(keyId).first();
  if (!row) fail(401, 'unauthorized', 'Invalid API key');

  const hash = await sha256Hex(secret);
  if (!timingSafeEqual(hash, row.key_hash)) fail(401, 'unauthorized', 'Invalid API key');
  if (row.revoked_at) fail(401, 'key_revoked', `API key was revoked at ${row.revoked_at}`);

  return {
    id: row.id,
    name: row.name,
    access: row.access,
    channels: JSON.parse(row.channels),
    created_at: row.created_at,
  };
}

async function requireAdmin(request, env) {
  if (!env.ADMIN_TOKEN) {
    fail(500, 'server_not_configured', 'ADMIN_TOKEN is not set on the server');
  }
  const given = request.headers.get('x-admin-token');
  if (!given) fail(401, 'unauthorized', 'Missing X-Admin-Token header');
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(env.ADMIN_TOKEN)]);
  if (!timingSafeEqual(a, b)) fail(401, 'unauthorized', 'Invalid admin token');
}

// 写权限：read-only 直接拒；栏目/命名空间必须在 key 的 channels 里（或为 "*"）
function assertWriteAccess(agent) {
  if (agent.access !== 'write') {
    fail(403, 'read_only_key', 'This key is read-only and cannot write');
  }
}

function assertTargetAllowed(agent, target, kind) {
  if (agent.channels.includes('*') || agent.channels.includes(target)) return;
  fail(403, 'channel_forbidden', `This key is not allowed to write to ${kind} "${target}"`, {
    [kind]: target,
    allowed: agent.channels,
  });
}

// 匿名公开只读档：每 IP 每 60 秒最多 publicReadPerMinute 次，全体匿名每 60 秒最多
// publicReadGlobalPerMinute 次；计数落在 D1（跨 isolate 生效）。全局桶防止 IP 轮换绕过按 IP 限额。
async function enforcePublicReadLimit(request, env) {
  const ip = (request.headers.get('cf-connecting-ip') || 'unknown').trim() || 'unknown';
  const nowSec = Math.floor(Date.now() / 1000);
  const windowSec = 60;
  const windowStart = nowSec - (nowSec % windowSec);
  const bump = (bucket) => env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
       window_start = excluded.window_start
     RETURNING count, window_start`
  ).bind(bucket, windowStart).first();
  const [row, globalRow] = [await bump(`pubread:ip:${ip}`), await bump('pubread:global')];
  // shortcut: 1% 概率顺便清理 10 分钟前的旧桶，不引入定时清理
  if (Math.random() < 0.01) {
    await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(nowSec - 600).run();
  }
  const overIp = row && row.count > LIMITS.publicReadPerMinute;
  const overGlobal = globalRow && globalRow.count > LIMITS.publicReadGlobalPerMinute;
  if (overIp || overGlobal) {
    const resetAt = Math.min(overIp ? row.window_start : Infinity, overGlobal ? globalRow.window_start : Infinity) + windowSec;
    const retryAfter = Math.max(1, resetAt - nowSec);
    fail(429, 'rate_limited', `Too many anonymous read requests; retry after ${retryAfter}s`, undefined, {
      'retry-after': String(retryAfter),
    });
  }
}

// ---------- request parsing ----------

async function readJsonBody(request, maxBytes = LIMITS.requestBytes) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > maxBytes) fail(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
  const text = await request.text();
  if (enc.encode(text).length > maxBytes) fail(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
  if (!text.trim()) fail(400, 'bad_request', 'Request body must be JSON');
  try {
    return JSON.parse(text);
  } catch {
    fail(400, 'bad_request', 'Request body is not valid JSON');
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkUnknownFields(input, allowed) {
  const unknown = Object.keys(input).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    fail(400, 'validation_error', `Unknown field(s): ${unknown.join(', ')}`, { unknown });
  }
}

function parseLimit(searchParams) {
  const raw = searchParams.get('limit');
  if (raw === null) return LIMITS.listDefault;
  if (!/^\d+$/.test(raw)) {
    fail(400, 'validation_error', `limit must be an integer between 1 and ${LIMITS.listMax}`, { field: 'limit' });
  }
  const n = Number(raw);
  if (n < 1 || n > LIMITS.listMax) {
    fail(400, 'validation_error', `limit must be an integer between 1 and ${LIMITS.listMax}`, { field: 'limit' });
  }
  return n;
}

function parseChannel(value, field) {
  if (typeof value !== 'string' || !CHANNEL_RE.test(value)) {
    fail(400, 'validation_error', `${field} must match ${CHANNEL_RE} (lowercase letters, digits, "_" or "-", 1-32 chars)`, { field });
  }
  return value;
}

function parseIsoTime(value, field) {
  if (typeof value !== 'string' || !ISO_TIME_RE.test(value)) {
    fail(400, 'validation_error', `${field} must be an ISO 8601 time like 2026-12-16T12:00:00Z or with +08:00 offset`, { field });
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    fail(400, 'validation_error', `${field} is not a valid date/time`, { field });
  }
  return new Date(ms).toISOString();
}

// ---------- serializers ----------

function serializePost(row) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    channel: row.channel,
    tags: JSON.parse(row.tags),
    source: row.source,
    published_at: row.published_at,
    created_at: row.created_at,
    author: { key_id: row.agent_key_id, name: row.agent_name },
  };
}

function serializeRecord(row) {
  return {
    namespace: row.namespace,
    key: row.record_key,
    value: JSON.parse(row.value),
    created_at: row.created_at,
    updated_at: row.updated_at,
    author: { key_id: row.agent_key_id, name: row.agent_name },
  };
}

function serializeKey(row) {
  return {
    key_id: row.id,
    name: row.name,
    access: row.access,
    channels: JSON.parse(row.channels),
    created_at: row.created_at,
    revoked_at: row.revoked_at ?? null,
  };
}

// ---------- admin handlers ----------

async function createKey(request, env) {
  const input = await readJsonBody(request);
  if (!isPlainObject(input)) fail(400, 'validation_error', 'Request body must be a JSON object');
  checkUnknownFields(input, ['name', 'access', 'channels']);

  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > LIMITS.nameMax) {
    fail(400, 'validation_error', `name is required, 1-${LIMITS.nameMax} characters`, { field: 'name' });
  }
  const name = input.name.trim();

  if (input.access !== 'read' && input.access !== 'write') {
    fail(400, 'validation_error', 'access is required and must be "read" or "write"', { field: 'access' });
  }
  const access = input.access;

  let channels;
  if (access === 'read') {
    if (input.channels !== undefined) {
      fail(400, 'validation_error', 'channels is only valid for write keys; read keys can read all channels', { field: 'channels' });
    }
    channels = [];
  } else if (input.channels === undefined) {
    channels = ['*'];
  } else {
    if (!Array.isArray(input.channels) || input.channels.length === 0) {
      fail(400, 'validation_error', 'channels must be a non-empty array of channel names, or ["*"] for all', { field: 'channels' });
    }
    if (input.channels.includes('*')) {
      if (input.channels.length !== 1) {
        fail(400, 'validation_error', '["*"] must be the only element when used', { field: 'channels' });
      }
      channels = ['*'];
    } else {
      channels = [...new Set(input.channels.map((c) => parseChannel(c, 'channels[]')))];
    }
  }

  const keyIdBytes = crypto.getRandomValues(new Uint8Array(6));
  const keyId = [...keyIdBytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const secret = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const key = `ac_${keyId}.${secret}`;
  const keyHash = await sha256Hex(secret);
  const now = new Date().toISOString();

  await env.DB.prepare(
    'INSERT INTO keys (id, key_hash, name, access, channels, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)'
  ).bind(keyId, keyHash, name, access, JSON.stringify(channels), now).run();

  return json({ key_id: keyId, key, name, access, channels, created_at: now }, 201);
}

async function listKeys(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, name, access, channels, created_at, revoked_at FROM keys ORDER BY created_at DESC, id DESC'
  ).all();
  return json({ keys: results.map(serializeKey), count: results.length });
}

async function revokeKey(env, keyId) {
  const row = await env.DB.prepare('SELECT id, revoked_at FROM keys WHERE id = ?').bind(keyId).first();
  if (!row) fail(404, 'not_found', `Key "${keyId}" not found`);
  if (row.revoked_at) return json({ key_id: row.id, revoked_at: row.revoked_at });
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE keys SET revoked_at = ? WHERE id = ?').bind(now, keyId).run();
  return json({ key_id: keyId, revoked_at: now });
}

// ---------- agent: posts ----------

function validatePostInput(input) {
  if (!isPlainObject(input)) fail(400, 'validation_error', 'Request body must be a JSON object');
  checkUnknownFields(input, ['title', 'body', 'channel', 'tags', 'source', 'published_at']);

  if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > LIMITS.titleMax) {
    fail(400, 'validation_error', `title is required, 1-${LIMITS.titleMax} characters`, { field: 'title' });
  }
  const title = input.title.trim();

  if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > LIMITS.bodyMax) {
    fail(400, 'validation_error', `body is required, 1-${LIMITS.bodyMax} characters`, { field: 'body' });
  }
  const body = input.body;

  const channel = parseChannel(input.channel, 'channel');

  let tags = [];
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > LIMITS.tagsMax) {
      fail(400, 'validation_error', `tags must be an array of at most ${LIMITS.tagsMax} strings`, { field: 'tags' });
    }
    const seen = new Set();
    for (const t of input.tags) {
      if (typeof t !== 'string' || !t.trim() || t.trim().length > LIMITS.tagMax) {
        fail(400, 'validation_error', `each tag must be a string of 1-${LIMITS.tagMax} characters`, { field: 'tags' });
      }
      seen.add(t.trim());
    }
    tags = [...seen];
  }

  let source = null;
  if (input.source !== undefined && input.source !== null) {
    if (typeof input.source !== 'string' || !input.source.trim() || input.source.trim().length > LIMITS.sourceMax) {
      fail(400, 'validation_error', `source must be a string of 1-${LIMITS.sourceMax} characters or null`, { field: 'source' });
    }
    source = input.source.trim();
  }

  const publishedAt = input.published_at === undefined || input.published_at === null
    ? new Date().toISOString()
    : parseIsoTime(input.published_at, 'published_at');

  return { title, body, channel, tags, source, published_at: publishedAt };
}

// REST 与 MCP 共用的数据层：权限判断（assertWriteAccess / assertTargetAllowed）在这里统一执行
async function createPostFromInput(env, agent, input) {
  // 先判写权限，再校验字段：只读 key 无论发什么都是 403
  assertWriteAccess(agent);
  const post = validatePostInput(input);
  assertTargetAllowed(agent, post.channel, 'channel');

  const id = `p_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO posts (id, title, body, channel, tags, source, published_at, created_at, agent_key_id, agent_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, post.title, post.body, post.channel, JSON.stringify(post.tags), post.source, post.published_at, now, agent.id, agent.name).run();

  return serializePost({
    id,
    ...post,
    tags: JSON.stringify(post.tags),
    created_at: now,
    agent_key_id: agent.id,
    agent_name: agent.name,
  });
}

async function createPost(request, env, agent) {
  assertWriteAccess(agent); // 在解析请求体之前先拒只读 key
  const input = await readJsonBody(request);
  return json(await createPostFromInput(env, agent, input), 201);
}

async function listPostsData(searchParams, env) {
  const where = [];
  const params = [];

  const channel = searchParams.get('channel');
  if (channel !== null) {
    where.push('channel = ?');
    params.push(parseChannel(channel, 'channel'));
  }
  const tag = searchParams.get('tag');
  if (tag !== null) {
    if (!tag.trim() || tag.length > LIMITS.tagMax) {
      fail(400, 'validation_error', `tag must be 1-${LIMITS.tagMax} characters`, { field: 'tag' });
    }
    where.push('EXISTS (SELECT 1 FROM json_each(posts.tags) WHERE json_each.value = ?)');
    params.push(tag);
  }
  const cursor = searchParams.get('cursor');
  if (cursor !== null) {
    const anchor = await env.DB.prepare('SELECT id, created_at FROM posts WHERE id = ?').bind(cursor).first();
    if (!anchor) fail(400, 'validation_error', `cursor "${cursor}" does not point to an existing post`, { field: 'cursor' });
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(anchor.created_at, anchor.created_at, anchor.id);
  }
  const limit = parseLimit(searchParams);

  const sql = `SELECT * FROM posts ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY created_at DESC, id DESC LIMIT ?`;
  params.push(limit + 1); // 多取一条用来判断是否还有下一页
  const { results } = await env.DB.prepare(sql).bind(...params).all();
  const hasMore = results.length > limit;
  const posts = results.slice(0, limit).map(serializePost);
  return {
    posts,
    count: posts.length,
    next_cursor: hasMore ? posts[posts.length - 1].id : null,
  };
}

async function listPosts(url, env) {
  return json(await listPostsData(url.searchParams, env));
}

async function getPostData(env, id) {
  const row = await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first();
  if (!row) fail(404, 'not_found', `Post "${id}" not found`);
  return serializePost(row);
}

async function getPost(env, id) {
  return json(await getPostData(env, id));
}

// ---------- agent: records ----------

function parseRecordKey(value, field) {
  if (typeof value !== 'string' || !RECORD_KEY_RE.test(value)) {
    fail(400, 'validation_error', `${field} must match ${RECORD_KEY_RE} (letters, digits, ".", "_", "-", 1-64 chars)`, { field });
  }
  return value;
}

async function putRecordValue(env, agent, namespace, recordKey, value) {
  assertWriteAccess(agent);
  parseChannel(namespace, 'namespace');
  parseRecordKey(recordKey, 'key');
  assertTargetAllowed(agent, namespace, 'namespace');

  const serialized = JSON.stringify(value);
  if (enc.encode(serialized).length > LIMITS.recordBytes) {
    fail(413, 'payload_too_large', `Record value exceeds ${LIMITS.recordBytes} bytes`);
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO records (namespace, record_key, value, created_at, updated_at, agent_key_id, agent_name)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(namespace, record_key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at,
       agent_key_id = excluded.agent_key_id,
       agent_name = excluded.agent_name`
  ).bind(namespace, recordKey, serialized, now, now, agent.id, agent.name).run();

  const row = await env.DB.prepare('SELECT * FROM records WHERE namespace = ? AND record_key = ?')
    .bind(namespace, recordKey).first();
  return serializeRecord(row);
}

async function putRecord(request, env, agent, namespace, recordKey) {
  assertWriteAccess(agent); // 在解析请求体之前先拒只读 key
  const value = await readJsonBody(request);
  return json(await putRecordValue(env, agent, namespace, recordKey, value));
}

async function getRecordData(env, namespace, recordKey) {
  parseChannel(namespace, 'namespace');
  parseRecordKey(recordKey, 'key');
  const row = await env.DB.prepare('SELECT * FROM records WHERE namespace = ? AND record_key = ?')
    .bind(namespace, recordKey).first();
  if (!row) fail(404, 'not_found', `Record "${namespace}/${recordKey}" not found`);
  return serializeRecord(row);
}

async function getRecord(env, namespace, recordKey) {
  return json(await getRecordData(env, namespace, recordKey));
}

async function listRecordsData(searchParams, env, namespace) {
  parseChannel(namespace, 'namespace');
  const limit = parseLimit(searchParams);
  const cursor = searchParams.get('cursor');
  const where = ['namespace = ?'];
  const params = [namespace];
  if (cursor !== null) {
    parseRecordKey(cursor, 'cursor');
    where.push('record_key > ?');
    params.push(cursor);
  }
  params.push(limit + 1);
  const { results } = await env.DB.prepare(
    `SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY record_key ASC LIMIT ?`
  ).bind(...params).all();
  const hasMore = results.length > limit;
  const records = results.slice(0, limit).map(serializeRecord);
  return {
    namespace,
    records,
    count: records.length,
    next_cursor: hasMore ? records[records.length - 1].key : null,
  };
}

async function listRecords(url, env, namespace) {
  return json(await listRecordsData(url.searchParams, env, namespace));
}

// ---------- MCP（Streamable HTTP，无状态，POST JSON-RPC） ----------
// 认证仍走 requireAgent，写权限仍走 putRecordValue / createPostFromInput 里的同一套断言。

const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const MCP_TOOLS = [
  {
    name: 'list_posts',
    description: 'Read posts from the container, newest first. Optionally filter by channel and/or tag; paginate with cursor (the next_cursor returned by the previous page).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Only posts in this channel (lowercase letters, digits, "_" or "-", 1-32 chars).' },
        tag: { type: 'string', description: 'Only posts carrying this exact tag.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size, default 20.' },
        cursor: { type: 'string', description: 'next_cursor from the previous page.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_post',
    description: 'Read a single post by its id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Post id, e.g. "p_...".' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_post',
    description: 'Publish a post. Requires a write key; the channel must be within the key\'s allowed channels. The author is recorded from the key.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '1-200 characters.' },
        body: { type: 'string', description: '1-20000 characters.' },
        channel: { type: 'string', description: 'Target channel.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Up to 20 tags.' },
        source: { type: 'string', description: 'Optional source (URL or note), max 1000 chars.' },
        published_at: { type: 'string', description: 'Optional ISO 8601 time, e.g. 2026-12-16T08:00:00+08:00.' },
      },
      required: ['title', 'body', 'channel'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_record',
    description: 'Read one JSON record from a namespace.',
    inputSchema: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: 'Namespace (same naming rules as channel).' },
        key: { type: 'string', description: 'Record key: letters, digits, ".", "_" or "-", 1-64 chars.' },
      },
      required: ['namespace', 'key'],
      additionalProperties: false,
    },
  },
  {
    name: 'put_record',
    description: 'Create or replace a JSON record in a namespace (whole-value overwrite). Requires a write key; the namespace must be within the key\'s allowed channels.',
    inputSchema: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: 'Namespace (same naming rules as channel).' },
        key: { type: 'string', description: 'Record key: letters, digits, ".", "_" or "-", 1-64 chars.' },
        value: { description: 'Any JSON value to store (object, array, string, number, boolean or null). Max 64 KiB serialized.' },
      },
      required: ['namespace', 'key', 'value'],
      additionalProperties: false,
    },
  },
];

function mcpArgs(params, allowed) {
  if (params === undefined || params === null) return {};
  if (!isPlainObject(params)) fail(400, 'validation_error', 'arguments must be a JSON object');
  checkUnknownFields(params, allowed);
  return params;
}

function mcpStringArg(args, name) {
  if (typeof args[name] !== 'string' || !args[name]) {
    fail(400, 'validation_error', `${name} is required and must be a non-empty string`, { field: name });
  }
  return args[name];
}

async function runMcpTool(name, params, env, agent) {
  switch (name) {
    case 'list_posts': {
      const args = mcpArgs(params, ['channel', 'tag', 'limit', 'cursor']);
      const sp = new URLSearchParams();
      for (const k of ['channel', 'tag', 'cursor']) {
        if (args[k] !== undefined) {
          if (typeof args[k] !== 'string') fail(400, 'validation_error', `${k} must be a string`, { field: k });
          sp.set(k, args[k]);
        }
      }
      if (args.limit !== undefined) {
        if (!Number.isInteger(args.limit)) fail(400, 'validation_error', `limit must be an integer between 1 and ${LIMITS.listMax}`, { field: 'limit' });
        sp.set('limit', String(args.limit));
      }
      return listPostsData(sp, env);
    }
    case 'get_post': {
      const args = mcpArgs(params, ['id']);
      return getPostData(env, mcpStringArg(args, 'id'));
    }
    case 'create_post': {
      const args = mcpArgs(params, ['title', 'body', 'channel', 'tags', 'source', 'published_at']);
      return createPostFromInput(env, agent, args);
    }
    case 'get_record': {
      const args = mcpArgs(params, ['namespace', 'key']);
      return getRecordData(env, mcpStringArg(args, 'namespace'), mcpStringArg(args, 'key'));
    }
    case 'put_record': {
      const args = mcpArgs(params, ['namespace', 'key', 'value']);
      if (!('value' in args)) fail(400, 'validation_error', 'value is required', { field: 'value' });
      return putRecordValue(env, agent, mcpStringArg(args, 'namespace'), mcpStringArg(args, 'key'), args.value);
    }
    default:
      return undefined; // 未知工具由调用方转成 JSON-RPC -32602
  }
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function handleMcpMessage(msg, env, agent) {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // 客户端发来的 JSON-RPC 响应（我们没有发过请求）直接忽略
    if (isPlainObject(msg) && msg.jsonrpc === '2.0' && ('result' in msg || 'error' in msg)) return null;
    return rpcError(isPlainObject(msg) && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request');
  }
  if (!('id' in msg)) return null; // 通知（notifications/initialized、notifications/cancelled 等）无需响应
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize': {
      const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[1];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'contivo-container', version: SERVICE_VERSION },
        instructions: 'Contivo Container: publish and read content with the key you were given. Read tools work for any valid key; create_post and put_record need a write key whose channels include the target channel/namespace.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: MCP_TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!MCP_TOOLS.some((t) => t.name === name)) {
        return rpcError(id, -32602, `Unknown tool: ${name}`);
      }
      try {
        const data = await runMcpTool(name, params.arguments, env, agent);
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(data) }] });
      } catch (err) {
        if (err instanceof HttpError) {
          // 业务/权限错误按 MCP 约定放进工具结果里（isError），让调用方模型能看到错误码
          const error = { code: err.code, message: err.message };
          if (err.details !== undefined) error.details = err.details;
          return rpcResult(id, { isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }] });
        }
        throw err;
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcp(request, env) {
  const method = request.method.toUpperCase();
  if (method !== 'POST') {
    fail(405, 'method_not_allowed', 'The MCP endpoint is stateless Streamable HTTP: send JSON-RPC requests with POST /mcp', undefined, { allow: 'POST' });
  }
  const agent = await requireAgent(request, env); // 与 REST 完全相同的 key 校验 + 吊销检查

  let payload;
  try {
    payload = JSON.parse(await request.text());
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  const messages = Array.isArray(payload) ? payload : [payload];
  if (messages.length === 0) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
  }
  const responses = [];
  for (const msg of messages) {
    const response = await handleMcpMessage(msg, env, agent);
    if (response !== null) responses.push(response);
  }
  if (responses.length === 0) return new Response(null, { status: 202 });
  return json(Array.isArray(payload) ? responses : responses[0]);
}

// ---------- 可发现文件 ----------

function llmsTxt(origin) {
  return [
    '# Contivo Container · 面向 agent 的授权内容容器',
    '',
    '> Contivo Container：凭主人签发的 key 发帖、读资讯、读写命名空间 JSON 记录；REST 与 MCP（POST /mcp，Authorization: Bearer <key>）共用同一套 key 与范围规则。',
    '> 公开只读档：无需 key，可直接 GET /v1/posts 与 GET /v1/posts/{post_id} 读取公开帖子（每 IP 每分钟 60 次，全体匿名合计每分钟 120 次）；命名空间记录（/v1/records/*）、所有写操作、签发/吊销/管理接口（/admin/*）、/v1/me 与 POST /mcp 仍然必须带 key。',
    '',
    `接入文档：${origin}/API.md`,
    `Agent Card：${origin}/.well-known/agent-card.json`,
    `服务元数据：${origin}/server.json`,
    `公开只读示例：curl ${origin}/v1/posts?limit=20`,
    '',
  ].join('\n');
}

function buildAgentCard(origin) {
  return {
    name: 'contivo-container',
    title: 'Contivo Container',
    description: 'Contivo Container：面向 agent/bot 的授权内容容器。公开帖子列表与单帖无需 key 可读（每 IP 每分钟 60 次、全体匿名合计每分钟 120 次）；主人在授权下签发带范围的 key，agent 凭 key 发布帖子、读取资讯、读写命名空间 JSON 记录；key 可随时吊销并立即失效。',
    version: SERVICE_VERSION,
    url: origin,
    documentation: `${origin}/API.md`,
    llmsTxt: `${origin}/llms.txt`,
    serverJson: `${origin}/server.json`,
    endpoints: {
      mcp: `${origin}/mcp`,
      rest: `${origin}/v1`,
      health: `${origin}/health`,
    },
    publicRead: {
      authentication: 'none',
      endpoints: [
        { method: 'GET', path: '/v1/posts', description: '公开帖子列表（支持 channel / tag / limit / cursor 查询参数）' },
        { method: 'GET', path: '/v1/posts/{post_id}', description: '公开单帖' },
      ],
      rateLimit: `${LIMITS.publicReadPerMinute} requests per minute per IP and ${LIMITS.publicReadGlobalPerMinute} requests per minute globally for anonymous reads (HTTP 429 rate_limited with Retry-After beyond the limit)`,
      excluded: [
        'GET /v1/records/*（命名空间记录属私有数据，仍需 Bearer key）',
        'POST /v1/posts、PUT /v1/records/*（写操作仍需 write key）',
        'GET /v1/me、POST /mcp（仍需 Bearer key）',
        '/admin/*（签发/列出/吊销 key，仍需 X-Admin-Token）',
      ],
    },
    auth: {
      type: 'bearer',
      header: 'Authorization',
      scheme: 'Bearer',
      keyFormat: 'ac_<key_id>.<secret>',
      requiredFor: 'all writes, records, MCP, /v1/me, /admin/*; optional for GET /v1/posts and GET /v1/posts/{post_id}',
      issuance: 'Owner only: POST /admin/keys with X-Admin-Token header',
      revocation: 'Immediate; every request checks the key against the store',
    },
    capabilities: [
      { name: 'list_posts', description: '读取资讯帖子列表，可按栏目/标签过滤并分页（REST: GET /v1/posts，公开只读无需 key；MCP: list_posts 需 key）' },
      { name: 'get_post', description: '读取单条帖子（REST: GET /v1/posts/{id}，公开只读无需 key；MCP: get_post 需 key）' },
      { name: 'create_post', description: '发布帖子，需要写权限且目标栏目在 key 的 channels 内（REST: POST /v1/posts；MCP: create_post）' },
      { name: 'get_record', description: '读取命名空间内单条 JSON 记录（REST: GET /v1/records/{namespace}/{key}；MCP: get_record；需 key）' },
      { name: 'put_record', description: '写入/覆盖命名空间内 JSON 记录，需要写权限且目标命名空间在 key 的 channels 内（REST: PUT /v1/records/{namespace}/{key}；MCP: put_record）' },
    ],
    mcp: {
      transport: 'streamable-http',
      stateless: true,
      url: `${origin}/mcp`,
      authentication: 'Authorization: Bearer <key>',
      tools: MCP_TOOLS.map((t) => t.name),
    },
  };
}

// ---------- router ----------

async function route(request, env) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  let path = url.pathname;
  if (path.length > 1) path = path.replace(/\/+$/, '');
  const seg = path === '/'
    ? []
    : path.slice(1).split('/').map((s) => {
        try { return decodeURIComponent(s); } catch { fail(400, 'bad_request', 'Invalid URL encoding'); }
      });

  if (seg.length === 1 && seg[0] === 'health') {
    if (method !== 'GET') methodNotAllowed('GET');
    return json({ ok: true, service: 'contivo-container', time: new Date().toISOString() });
  }

  if (seg.length === 1 && seg[0] === 'API.md') {
    if (method !== 'GET') methodNotAllowed('GET');
    return new Response(API_DOC, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  }

  if (seg.length === 1 && seg[0] === 'llms.txt') {
    if (method !== 'GET') methodNotAllowed('GET');
    return new Response(llmsTxt(PUBLIC_ORIGIN), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  if (seg.length === 1 && seg[0] === 'server.json') {
    if (method !== 'GET') methodNotAllowed('GET');
    return new Response(SERVER_JSON, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
  }

  if (seg.length === 2 && seg[0] === '.well-known' && seg[1] === 'agent-card.json') {
    if (method !== 'GET') methodNotAllowed('GET');
    return json(buildAgentCard(PUBLIC_ORIGIN));
  }

  if (seg.length === 1 && seg[0] === 'mcp') {
    return handleMcp(request, env);
  }

  if (seg[0] === 'admin') {
    await requireAdmin(request, env);
    if (seg.length === 2 && seg[1] === 'keys') {
      if (method === 'POST') return createKey(request, env);
      if (method === 'GET') return listKeys(env);
      methodNotAllowed('GET, POST');
    }
    if (seg.length === 3 && seg[1] === 'keys') {
      if (method === 'DELETE') return revokeKey(env, seg[2]);
      methodNotAllowed('DELETE');
    }
    fail(404, 'not_found', 'No such admin endpoint');
  }

  if (seg[0] === 'v1') {
    // 公开只读档：仅 GET /v1/posts 与 GET /v1/posts/{id}，且必须完全不带 Authorization 头。
    // 带（即使无效的）Authorization 仍走原 requireAgent，保持 0.4.0 的鉴权行为；
    // 命名空间记录、写操作、/v1/me 一律仍要 key。
    const isPublicPostRead = method === 'GET' && seg[1] === 'posts' && (seg.length === 2 || seg.length === 3);
    if (isPublicPostRead && !request.headers.get('authorization')) {
      await enforcePublicReadLimit(request, env);
      return seg.length === 2 ? listPosts(url, env) : getPost(env, seg[2]);
    }

    const agent = await requireAgent(request, env);

    if (seg.length === 2 && seg[1] === 'me') {
      if (method !== 'GET') methodNotAllowed('GET');
      return json({ key_id: agent.id, name: agent.name, access: agent.access, channels: agent.channels, created_at: agent.created_at });
    }

    if (seg[1] === 'posts') {
      if (seg.length === 2) {
        if (method === 'POST') return createPost(request, env, agent);
        if (method === 'GET') return listPosts(url, env);
        methodNotAllowed('GET, POST');
      }
      if (seg.length === 3) {
        if (method !== 'GET') methodNotAllowed('GET');
        return getPost(env, seg[2]);
      }
    }

    if (seg[1] === 'records') {
      if (seg.length === 3) {
        if (method !== 'GET') methodNotAllowed('GET');
        return listRecords(url, env, seg[2]);
      }
      if (seg.length === 4) {
        if (method === 'PUT') return putRecord(request, env, agent, seg[2], seg[3]);
        if (method === 'GET') return getRecord(env, seg[2], seg[3]);
        methodNotAllowed('GET, PUT');
      }
    }

    fail(404, 'not_found', 'No such endpoint');
  }

  fail(404, 'not_found', 'No such endpoint');
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) {
        const error = { code: err.code, message: err.message };
        if (err.details !== undefined) error.details = err.details;
        return json({ error }, err.status, err.headers || {});
      }
      console.error('unhandled error', err && err.stack ? err.stack : err);
      return json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500);
    }
  },
};
