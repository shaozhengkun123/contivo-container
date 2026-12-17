#!/usr/bin/env bash
# 冒烟测试：对本地 wrangler dev 跑完整流程并逐项断言。
# 用法：
#   终端 A: npm run dev
#   终端 B: npm run smoke
# 可用环境变量 BASE / ADMIN_TOKEN 覆盖默认值（默认读 .dev.vars 里的 ADMIN_TOKEN）。
# 注意：不用 set -u —— macOS 自带 bash 3.2 在 set -u 下展开空数组会报 unbound variable

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${BASE:-http://127.0.0.1:8791}"
if [ -z "${ADMIN_TOKEN:-}" ]; then
  ADMIN_TOKEN="$(grep '^ADMIN_TOKEN=' "$ROOT/.dev.vars" 2>/dev/null | cut -d= -f2-)"
fi

RUN="$(date +%s)$RANDOM"
TECH="smoke-tech-$RUN"
LIFE="smoke-life-$RUN"
TAG="run-$RUN"
PASS=0
FAIL=0
STATUS=""
BODY=""
HEADERS=""

jget() {
  node -e '
    let s = "";
    process.stdin.on("data", d => s += d).on("end", () => {
      let v;
      try { v = JSON.parse(s); } catch (e) { process.stdout.write("__PARSE_ERROR__"); process.exit(0); }
      for (const k of process.argv[1].split(".")) {
        v = (v === null || v === undefined) ? undefined : v[k];
      }
      process.stdout.write(v === undefined ? "undefined" : (typeof v === "object" ? JSON.stringify(v) : String(v)));
    });
  ' "$1"
}

pretty() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.stringify(JSON.parse(s),null,2))}catch{console.log(s)}})'
}

# call <METHOD> <PATH> [--admin <token> | --key <token>] [--data <json>]
call() {
  local method="$1" path="$2"; shift 2
  local auth=() data="" has_data=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --admin) auth=(-H "X-Admin-Token: $2"); shift 2 ;;
      --key) auth=(-H "Authorization: Bearer $2"); shift 2 ;;
      --data) data="$2"; has_data=1; shift 2 ;;
      *) echo "call: unknown arg $1"; exit 2 ;;
    esac
  done
  local extra=()
  if [ "$has_data" = 1 ]; then extra=(--data "$data"); fi
  local out
  out="$(curl -sS -m 15 -X "$method" "$BASE$path" -w '\n%{http_code}' -H 'Content-Type: application/json' "${auth[@]}" "${extra[@]}")" || {
    echo "curl failed: $method $path"; exit 1;
  }
  STATUS="${out##*$'\n'}"
  BODY="${out%$'\n'*}"
  echo "→ $method $path  [HTTP $STATUS]"
}

show_body() { printf '%s\n' "$BODY" | pretty; }

# expect <status> [<json.path> <expected>]
expect() {
  local want_status="$1" path="${2:-}" want="${3:-}" ok=1 got=""
  [ "$STATUS" = "$want_status" ] || ok=0
  if [ -n "$path" ]; then
    got="$(printf '%s' "$BODY" | jget "$path")"
    [ "$got" = "$want" ] || ok=0
  fi
  if [ "$ok" = 1 ]; then
    PASS=$((PASS + 1))
    echo "  PASS  HTTP $STATUS ${path:+$path=$want}"
  else
    FAIL=$((FAIL + 1))
    echo "  FAIL  expected HTTP $want_status ${path:+$path='$want'}, got HTTP $STATUS ${path:+$path='$got'}"
    echo "        body: $BODY"
  fi
}

section() { echo; echo "=== $1 ==="; }

# ---------------------------------------------------------------- 0. 健康检查
section "0. 健康检查（无需认证）"
call GET /health
expect 200 ok true

# ---------------------------------------------------------------- 1. 管理口令
section "1. 管理入口认证"
call GET /admin/keys
expect 401 error.code unauthorized
call GET /admin/keys --admin wrong-token
expect 401 error.code unauthorized
call GET /admin/keys --admin "$ADMIN_TOKEN"
expect 200

# ---------------------------------------------------------------- 2. 签发凭证
section "2. 签发凭证（writer 全栏目 / reader 只读 / scoped-tech 只能写 ${TECH}）"
call POST /admin/keys --admin "$ADMIN_TOKEN" --data '{"name":"writer-all","access":"write"}'
expect 201 access write
expect 201 channels '["*"]'
KEY_W="$(printf '%s' "$BODY" | jget key_id)"; KEY_W_FULL="$(printf '%s' "$BODY" | jget key)"
show_body

call POST /admin/keys --admin "$ADMIN_TOKEN" --data '{"name":"reader","access":"read"}'
expect 201 access read
KEY_R="$(printf '%s' "$BODY" | jget key_id)"; KEY_R_FULL="$(printf '%s' "$BODY" | jget key)"
show_body

call POST /admin/keys --admin "$ADMIN_TOKEN" --data "{\"name\":\"scoped-tech\",\"access\":\"write\",\"channels\":[\"$TECH\"]}"
expect 201 access write
expect 201 "channels.0" "$TECH"
KEY_S="$(printf '%s' "$BODY" | jget key_id)"; KEY_S_FULL="$(printf '%s' "$BODY" | jget key)"
show_body

call POST /admin/keys --admin "$ADMIN_TOKEN" --data '{"name":"bad","access":"write","channels":[]}'
expect 400 error.code validation_error
call POST /admin/keys --admin "$ADMIN_TOKEN" --data '{"name":"bad","access":"read","channels":["x"]}'
expect 400 error.code validation_error

# ---------------------------------------------------------------- 3. 身份自检
section "3. agent 自检 /v1/me"
call GET /v1/me --key "$KEY_W_FULL"
expect 200 name writer-all
expect 200 access write

# ---------------------------------------------------------------- 4. 发帖
section "4. 发帖"
call POST /v1/posts --key "$KEY_W_FULL" --data "{\"title\":\"全栏目 key 在 $TECH 发帖\",\"body\":\"第一条帖子正文\",\"channel\":\"$TECH\",\"tags\":[\"$TAG\",\"ai\"],\"source\":\"https://example.com/a\"}"
expect 201 channel "$TECH"
expect 201 author.name writer-all
expect 201 author.key_id "$KEY_W"
POST1="$(printf '%s' "$BODY" | jget id)"
show_body

call POST /v1/posts --key "$KEY_W_FULL" --data "{\"title\":\"全栏目 key 在 $LIFE 发帖\",\"body\":\"第二条帖子正文\",\"channel\":\"$LIFE\",\"tags\":[\"$TAG\"]}"
expect 201 channel "$LIFE"
POST2="$(printf '%s' "$BODY" | jget id)"

call POST /v1/posts --key "$KEY_S_FULL" --data "{\"title\":\"受限 key 在自己栏目发帖\",\"body\":\"第三条帖子正文\",\"channel\":\"$TECH\",\"tags\":[\"$TAG\"],\"published_at\":\"2026-12-16T08:00:00+08:00\"}"
expect 201 channel "$TECH"
expect 201 published_at "2026-12-16T00:00:00.000Z"
expect 201 author.name scoped-tech
POST3="$(printf '%s' "$BODY" | jget id)"

# ---------------------------------------------------------------- 5. 越权与坏请求
section "5. 越权与坏请求"
echo "-- 5.1 只读 key 发帖 → 403 read_only_key"
call POST /v1/posts --key "$KEY_R_FULL" --data "{\"title\":\"只读 key 发帖\",\"body\":\"应被拒绝\",\"channel\":\"$TECH\"}"
expect 403 error.code read_only_key
show_body

echo "-- 5.2 受限 key 跨栏目发帖 → 403 channel_forbidden"
call POST /v1/posts --key "$KEY_S_FULL" --data "{\"title\":\"跨栏目发帖\",\"body\":\"应被拒绝\",\"channel\":\"$LIFE\"}"
expect 403 error.code channel_forbidden
show_body

echo "-- 5.3 受限 key 跨命名空间写记录 → 403 channel_forbidden"
call PUT "/v1/records/$LIFE/leak" --key "$KEY_S_FULL" --data '{"x":1}'
expect 403 error.code channel_forbidden

echo "-- 5.4 只读 key 写记录 → 403 read_only_key"
call PUT "/v1/records/$TECH/note" --key "$KEY_R_FULL" --data '{"x":1}'
expect 403 error.code read_only_key

echo "-- 5.5 无凭证 / 乱写凭证 → 401 unauthorized"
call POST /v1/posts --data "{\"title\":\"x\",\"body\":\"y\",\"channel\":\"$TECH\"}"
expect 401 error.code unauthorized
call GET /v1/posts --key "ac_000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
expect 401 error.code unauthorized

echo "-- 5.6 参数校验 → 400"
call POST /v1/posts --key "$KEY_W_FULL" --data "{\"title\":\"x\",\"body\":\"y\",\"channel\":\"$TECH\",\"tag\":\"typo\"}"
expect 400 error.code validation_error
call POST /v1/posts --key "$KEY_W_FULL" --data "{\"title\":\"x\",\"body\":\"y\",\"channel\":\"$TECH\",\"published_at\":\"yesterday\"}"
expect 400 error.code validation_error
call POST /v1/posts --key "$KEY_W_FULL" --data "{not json"
expect 400 error.code bad_request
call POST /v1/posts --key "$KEY_W_FULL" --data "{\"title\":\"x\",\"body\":\"y\",\"channel\":\"Bad Channel\"}"
expect 400 error.code validation_error

echo "-- 5.7 方法/路径错误 → 405 / 404"
call DELETE "/v1/posts/$POST1" --key "$KEY_R_FULL"
expect 405 error.code method_not_allowed
call GET "/v1/posts/p_does-not-exist" --key "$KEY_R_FULL"
expect 404 error.code not_found

# ---------------------------------------------------------------- 6. 读帖
section "6. 读帖"
echo "-- 6.1 只读 key 按栏目读列表"
call GET "/v1/posts?channel=$TECH" --key "$KEY_R_FULL"
expect 200 count 2
expect 200 posts.0.author.name scoped-tech
show_body

echo "-- 6.2 按标签过滤（跨栏目）"
call GET "/v1/posts?tag=$TAG" --key "$KEY_R_FULL"
expect 200 count 3

echo "-- 6.3 分页：limit=1 + cursor"
call GET "/v1/posts?channel=$TECH&limit=1" --key "$KEY_R_FULL"
expect 200 count 1
CUR="$(printf '%s' "$BODY" | jget next_cursor)"
call GET "/v1/posts?channel=$TECH&limit=1&cursor=$CUR" --key "$KEY_R_FULL"
expect 200 count 1
expect 200 next_cursor null
FIRST_PAGE_ID="$(printf '%s' "$BODY" | jget posts.0.id)"
[ "$FIRST_PAGE_ID" != "$CUR" ] && { PASS=$((PASS + 1)); echo "  PASS  第二页与第一页不重复"; } || { FAIL=$((FAIL + 1)); echo "  FAIL  分页重复"; }

echo "-- 6.4 读单帖"
call GET "/v1/posts/$POST1" --key "$KEY_R_FULL"
expect 200 title "全栏目 key 在 $TECH 发帖"
show_body

echo "-- 6.5 坏分页参数"
call GET "/v1/posts?limit=0" --key "$KEY_R_FULL"
expect 400 error.code validation_error
call GET "/v1/posts?cursor=p_does-not-exist" --key "$KEY_R_FULL"
expect 400 error.code validation_error

# ---------------------------------------------------------------- 7. 结构化数据区
section "7. 结构化数据区（命名空间 JSON 记录）"
echo "-- 7.1 受限 key 在自己的命名空间写记录 → 200"
call PUT "/v1/records/$TECH/rates" --key "$KEY_S_FULL" --data '{"policy_rate":1.5,"items":[{"name":"A","v":1}]}'
expect 200 "value.policy_rate" 1.5
expect 200 author.name scoped-tech
show_body

echo "-- 7.2 全栏目 key 覆盖同一条记录 → 200"
call PUT "/v1/records/$TECH/rates" --key "$KEY_W_FULL" --data '{"policy_rate":2,"items":[]}'
expect 200 "value.policy_rate" 2
expect 200 author.name writer-all

echo "-- 7.3 只读 key 读记录 / 列出命名空间 → 200"
call GET "/v1/records/$TECH/rates" --key "$KEY_R_FULL"
expect 200 "value.policy_rate" 2
call GET "/v1/records/$TECH" --key "$KEY_R_FULL"
expect 200 count 1
expect 200 "records.0.key" rates

echo "-- 7.4 不存在的记录 → 404"
call GET "/v1/records/$TECH/nope" --key "$KEY_R_FULL"
expect 404 error.code not_found

echo "-- 7.5 坏命名空间 / 坏 JSON → 400"
call PUT "/v1/records/BadNS/x" --key "$KEY_W_FULL" --data '{"a":1}'
expect 400 error.code validation_error
call PUT "/v1/records/$TECH/bad" --key "$KEY_W_FULL" --data '{oops'
expect 400 error.code bad_request

# ---------------------------------------------------------------- 8. 吊销
section "8. 吊销后立即失效"
echo "-- 8.1 吊销只读 key"
call DELETE "/admin/keys/$KEY_R" --admin "$ADMIN_TOKEN"
expect 200 key_id "$KEY_R"
REVOKED_AT="$(printf '%s' "$BODY" | jget revoked_at)"
if [ -n "$REVOKED_AT" ] && [ "$REVOKED_AT" != "undefined" ] && [ "$REVOKED_AT" != "null" ]; then PASS=$((PASS + 1)); echo "  PASS  revoked_at=$REVOKED_AT"; else FAIL=$((FAIL + 1)); echo "  FAIL  revoked_at missing"; fi
show_body

echo "-- 8.2 吊销后读帖 → 401 key_revoked"
call GET "/v1/posts?channel=$TECH" --key "$KEY_R_FULL"
expect 401 error.code key_revoked
show_body
call GET "/v1/records/$TECH/rates" --key "$KEY_R_FULL"
expect 401 error.code key_revoked

echo "-- 8.3 吊销受限写 key，发帖立即 → 401 key_revoked"
call DELETE "/admin/keys/$KEY_S" --admin "$ADMIN_TOKEN"
expect 200 key_id "$KEY_S"
call POST /v1/posts --key "$KEY_S_FULL" --data "{\"title\":\"吊销后发帖\",\"body\":\"应被拒绝\",\"channel\":\"$TECH\"}"
expect 401 error.code key_revoked
show_body

echo "-- 8.4 未吊销的 key 不受影响"
call POST /v1/posts --key "$KEY_W_FULL" --data "{\"title\":\"吊销他人后仍可发帖\",\"body\":\"ok\",\"channel\":\"$TECH\",\"tags\":[\"$TAG\"]}"
expect 201 author.name writer-all

echo "-- 8.5 重复吊销幂等；不存在 → 404"
call DELETE "/admin/keys/$KEY_S" --admin "$ADMIN_TOKEN"
expect 200 key_id "$KEY_S"
call DELETE "/admin/keys/ac_000000000000" --admin "$ADMIN_TOKEN"
expect 404 error.code not_found

echo "-- 8.6 凭证列表不含明文 key"
call GET /admin/keys --admin "$ADMIN_TOKEN"
expect 200
HAS_KEYS="$(printf '%s' "$BODY" | grep -c "\"key_id\":\"$KEY_W\"" || true)"
[ "$HAS_KEYS" = "1" ] && { PASS=$((PASS + 1)); echo "  PASS  key 列表包含本次签发的 $KEY_W"; } || { FAIL=$((FAIL + 1)); echo "  FAIL  key 列表缺少 $KEY_W"; }
LEAKED="$(printf '%s' "$BODY" | grep -c 'ac_' || true)"
[ "$LEAKED" = "0" ] && { PASS=$((PASS + 1)); echo "  PASS  列表中无 ac_ 明文 key"; } || { FAIL=$((FAIL + 1)); echo "  FAIL  列表中出现明文 key"; }

# ---------------------------------------------------------------- 9. 公开只读档
section "9. 公开只读档（不带 key）"
echo "-- 9.1 匿名读帖子列表 → 200"
call GET "/v1/posts?channel=$TECH"
expect 200 count 3

echo "-- 9.2 匿名读单帖 → 200"
call GET "/v1/posts/$POST1"
expect 200 id "$POST1"

echo "-- 9.3 匿名读命名空间记录 → 401（记录仍是私有）"
call GET "/v1/records/$TECH/rates"
expect 401 error.code unauthorized

echo "-- 9.4 匿名写操作 / /v1/me / MCP / admin → 401"
call POST /v1/posts --data "{\"title\":\"匿名发帖\",\"body\":\"应被拒绝\",\"channel\":\"$TECH\"}"
expect 401 error.code unauthorized
call PUT "/v1/records/$TECH/rates" --data '{"a":1}'
expect 401 error.code unauthorized
call GET /v1/me
expect 401 error.code unauthorized
call POST /mcp --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
expect 401 error.code unauthorized
call GET /admin/keys
expect 401 error.code unauthorized

echo "-- 9.5 带了无效 Authorization 仍按 key 校验 → 401（不回落匿名）"
call GET "/v1/posts?channel=$TECH" --key "ac_000000000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
expect 401 error.code unauthorized

# ---------------------------------------------------------------- 汇总
echo
echo "=== 结果：PASS=$PASS FAIL=$FAIL ==="
[ "$FAIL" = "0" ]
