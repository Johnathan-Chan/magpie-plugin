// 自动路由组插件：页面服务 + 后台维护。
//
// 三个约束决定了这里的写法（0.1.4798 实测）：
// 1. magpie 的插件页 CSP 是 connect-src 'none'，页面自己发不出任何请求 →
//    page/ 只做带路页，真正的 UI 由这个 service 吐；数据直接内联进 HTML，
//    页面里没有一处 fetch。
// 2. 沙盒 frame（sandbox allow-scripts）没有 allow-forms，表单提交会被拦 →
//    所有操作都是 GET 链接 + 整页刷新，不用 POST 表单也不用 fetch。
// 3. SetOptions/SetPageOptions 无条件重启 Bun host，而本 service 就在 host 里 →
//    插件状态只写自己的 state.json，绝不写 magpie 的 options。
import { createServer } from "node:http"
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { aliasKeys, applyMerge, enabledModels, groupByModel, groupId, modelKey, nearMiss, pickModel, sameVersion, splitAliases, staleMembers } from "./lib.js"

const VERSION = "0.1.0"
const PLUGIN = "magpie-auto-group"
const ROUTING = PLUGIN + "/unlimited" // 与 unlimited.middleware.js 的 strategies key 对应
const DEFAULT_PORT = 3479

// ---- 状态 -----------------------------------------------------------------

function stateDir() {
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, PLUGIN)
  return path.join(os.homedir(), ".local", "state", PLUGIN)
}

const STATE_FILE = path.join(stateDir(), "state.json")

function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return {
      // 用户点名要维护的模型：{q 原样输入, aliases 用 | 分开的叫法, keys 命中的分组键, id 组 id}
      // 删组即从此移除。早期版本存的是字符串或 {keys}，这里顺手迁移。
      wanted: (Array.isArray(s.wanted) ? s.wanted : []).map((w) => {
        if (typeof w === "string") return { q: w, aliases: splitAliases(w), keys: [w], id: groupId(w) }
        if (!w || typeof w !== "object") return null
        const keys = Array.isArray(w.keys) ? w.keys : []
        // 老条目没有 aliases：把原来的 q 和已经匹配到的键都当别名，组不会缩小。
        const aliases = Array.isArray(w.aliases) ? w.aliases : [...new Set([...splitAliases(w.q), ...keys])]
        return { ...w, aliases, keys }
      }).filter((w) => w && w.keys.length),
      bili: s.bili && typeof s.bili === "object" ? s.bili : {},
      llm: s.llm && typeof s.llm === "object" ? s.llm : {},
      groupDefaults: s.groupDefaults && typeof s.groupDefaults === "object" ? s.groupDefaults : {},
      lastSync: s.lastSync || null,
      lastEdit: s.lastEdit || null,
      lastBili: s.lastBili || null,
      lastLlm: s.lastLlm || null,
      lastMerge: s.lastMerge || null,
      lastError: s.lastError || "",
    }
  } catch {
    return { wanted: [], bili: {}, llm: {}, groupDefaults: {}, lastSync: null, lastEdit: null, lastBili: null, lastLlm: null, lastMerge: null, lastError: "" }
  }
}

function saveState(s) {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  const tmp = STATE_FILE + ".tmp"
  writeFileSync(tmp, JSON.stringify(s, null, 2))
  renameSync(tmp, STATE_FILE)
}

// ---- magpie 调用 ----------------------------------------------------------

// web API（3430）要 cookie，key 在容器 env 里。
const WEB_KEY = process.env.MAGPIE_WEB_KEY || ""
const WEB_PORT = process.env.MAGPIE_WEB_PORT || "3430"

function loopback(addr) {
  let a = addr || "127.0.0.1:3425"
  if (a.startsWith("0.0.0.0:")) a = "127.0.0.1:" + a.slice(8)
  if (a.startsWith("[::]:")) a = "127.0.0.1:" + a.slice(5)
  return a
}

function webBase() {
  return "http://" + loopback(process.env.MAGPIE_ADDR).replace(/:\d+$/, "") + ":" + WEB_PORT
}

function gatewayBase() {
  return "http://" + loopback(process.env.MAGPIE_ADDR)
}

async function web(pathname, init) {
  const r = await fetch(webBase() + pathname, {
    ...init,
    headers: { "content-type": "application/json", cookie: "magpie_web_3430=" + WEB_KEY, ...(init && init.headers) },
    signal: AbortSignal.timeout(30000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error(pathname + " → " + r.status + " " + text.slice(0, 200))
  return text ? JSON.parse(text) : null
}

async function readProviders(state) {
  const r = await web("/api/providers")
  return Array.isArray(r.providers) ? r.providers : []
}

async function readGroups() {
  const r = await web("/api/groups")
  return Array.isArray(r.groups) ? r.groups : []
}


// ---- 策略模型（可选） -----------------------------------------------------
//
// 用户可能写多个叫法（用 | 分隔）。配了策略模型，就把「这几个叫法」和网关里
// 每个候选键一起交给它，由它判断哪些键是同一个底层模型；没配就只用别名匹配。

// 网关里全部候选键 → [{key, samples:[供应商 :: 模型名]}]
function keyIndex(providers, opts) {
  const map = new Map()
  for (const m of enabledModels(providers, opts)) {
    if (!map.has(m.key)) map.set(m.key, [])
    const list = map.get(m.key)
    const s = m.provider + " :: " + m.name
    if (list.length < 5 && !list.includes(s)) list.push(s)
  }
  return [...map].map(([key, samples]) => ({ key, samples }))
}

// 判断规则是 prompt，不是代码：改这里就能换判断口径。
const MERGE_RULES = `判断标准：
1. 同一个底层模型、只是不同供应商的叫法不同（大小写、连字符、vendor 前缀、厂商缩写 sn- 等）→ 是。
2. 同一模型的日期快照后缀（如 -1017、-20250630）→ 是；真正的版本号不同（如 4.1 与 4.2、5.3 与 5.4）→ 否。
3. 候选键完全没有任何版本号，而用户的叫法里带版本号 → 否（那通常是另一个更小的模型）。
4. free / 免费 与付费 → 否。
5. 尺寸或规格不同（如 35b 与 7b、omni 与普通、next 与普通）→ 否。
6. 拿不准 → 否。`

// d3 是决策模型（POST /v1/systemone），不是聊天模型：每个候选键问一个是/否，
// 一次读入所有问题，比逐个聊天快得多，也更容易守住「拿不准就说否」。
// 阈值 0.8 而非官方的 0.5：实测只输 "glm" 时，glm-5.4 / glm-5.2 会得到 0.59–0.66，
// 0.5 会把三个版本并成一组。
const D3_YES = 0.8

function aliasText(aliases) {
  return (aliases || []).map((a) => `「${a}」`).join("、")
}

async function askD3(base, aliases, index) {
  const questions = {}
  for (const x of index) {
    questions[x.key] = {
      type: "noul",
      instructions:
        `用户要建一个路由组，这个模型在网关里可能叫：${aliasText(aliases)}。
` +
        `候选模型键是「${x.key}」，由这些供应商提供：${x.samples.join("; ")}。
` +
        `它和用户说的这个模型是不是同一个底层模型？\n${MERGE_RULES}`,
    }
  }
  const r = await fetch(base + "/systemone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: { task: "LLM 网关模型归并" }, questions }),
    signal: AbortSignal.timeout(60000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error("策略模型 " + r.status + " " + text.slice(0, 160))
  const j = JSON.parse(text)
  const keys = []
  for (const [k, v] of Object.entries(j.answers || {})) {
    if (v && !v.error && typeof v.noul === "number" && v.noul >= D3_YES) keys.push(k)
  }
  return { name: "", keys, model: j.model || "d3" }
}

function llmPrompt(aliases, index) {
  return `你在给一个 LLM 网关做模型归并。下面是网关里已有的模型分组键，括号里是提供它的供应商和它们自己的叫法。

${index.map((x) => "- " + x.key + "  (" + x.samples.join(" | ") + ")").join("\n")}

用户要建的路由组，这个模型在网关里可能叫：${aliasText(aliases)}

判断上面哪些键指的是同一个底层模型，并且和用户说的这个模型是同一个。

硬规则（违反即错）：
${MERGE_RULES}

只输出一行 JSON，不要解释：
{"name":"规范显示名","keys":["键1","键2"]}`
}

async function askChat(base, state, aliases, index) {
  const l = state.llm || {}
  const body = {
    model: l.model || (await firstModel(base)),
    messages: [{ role: "user", content: llmPrompt(aliases, index) }],
    temperature: 0,
    max_tokens: 1500,
  }
  if (l.key) body.api_key = l.key // 有些网关只认 body 里的 key，不认 Bearer
  const headers = { "content-type": "application/json" }
  if (l.key) headers.authorization = "Bearer " + l.key
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error("策略模型 " + r.status + " " + text.slice(0, 160))
  const j = JSON.parse(text)
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {}
  // 有的模型把答案放在 reasoning 里，content 为 null。
  const out = pickModel(msg.content || msg.reasoning || msg.reasoning_content, index.map((x) => x.key))
  return { ...out, model: body.model }
}

// 两种协议自动区分：GET /models 回 {data:[…]} 是 OpenAI 兼容，回 {models:[…]} 是 d3。
// 地址允许写 http://host:4101 或 http://host:4102/v1，缺 /v1 时自动补一次。
async function llmKind(base) {
  for (const b of [base, base + "/v1"]) {
    let j
    try {
      const r = await fetch(b + "/models", { signal: AbortSignal.timeout(15000) })
      if (!r.ok) continue
      j = await r.json()
    } catch {
      continue
    }
    if (Array.isArray(j && j.models)) return { base: b, kind: "d3" }
    if (Array.isArray(j && j.data)) return { base: b, kind: "openai" }
  }
  throw new Error("策略模型 " + base + " 没有 OpenAI 兼容的 /models，也不是 d3")
}

async function askModel(state, aliases, index) {
  const l = state.llm || {}
  const url = String(l.url || "").trim().replace(/\/+$/, "").replace(/\/(chat\/completions|systemone)$/, "")
  if (!url) return null
  const probe = await llmKind(url)
  const out =
    probe.kind === "d3"
      ? await askD3(probe.base, aliases, index)
      : await askChat(probe.base, state, aliases, index)
  // lastLlm 只由 /add 的解析写：定时同步问的是「新键里有没有同款」，
  // 写进来会让页面把「没找到新的」误显示成「这次添加一个键都没匹配」。
  return { ...out, kind: probe.kind }
}

async function firstModel(base) {
  const r = await fetch(base + "/models", { signal: AbortSignal.timeout(15000) })
  const j = await r.json()
  const id = j && j.data && j.data[0] && j.data[0].id
  if (!id) throw new Error("策略模型没有配 model，且 " + base + "/models 里没有模型")
  return id
}

// ---- 按别名解析（需求②） -------------------------------------------------
//
// 同款模型在不同供应商里叫法不一致（dumate 没有 merge，id 是 deepseek-v41-flash；
// minimax 有 minimax-m4 与 minimaxm4）。插件不做任何猜测：用户用 | 把几个叫法
// 都写上，每个叫法各自匹配，取并集建组。新增供应商时，只要它的叫法命中其中
// 任何一个，就自动进组。

// resolveWanted: 输入（可用 | 分隔多个叫法）→ 要维护的组。
// 别名匹配先算出来（它一定进组）；配了策略模型就再让它从全部候选键里补。
// 组 id 取第一个叫法命中的第一个键，所以把规范叫法写在最前面，id 就稳定。
async function resolveWanted(state, query, providers) {
  const aliases = splitAliases(query)
  // 新加的组还没有排除名单；排除只在已建的组上生效。
  const named = aliasKeys(providers, aliases, {})
  const index = keyIndex(providers, {})
  const allKeys = index.map((x) => x.key)
  let keys = named
  let name = ""
  if (state.llm && state.llm.url) {
    try {
      const out = await askModel(state, aliases, index)
      state.lastLlm = { at: Date.now(), query: aliases.join(" | "), kind: out.kind, name: out.name, keys: [], model: out.model }
      if (out && out.keys.length) {
        // 策略模型给的键并进来，别名命中的永远保留。
        const merged = [...new Set([...named, ...out.keys])]
        // 用户没写版本号而它混了多个版本（"glm" → 5.4 + 5.3）：不建混版本的组。
        keys = sameVersion(aliases, merged) ? merged : []
        name = out.name || ""
      }
      // 页面显示的是最终进组的键，而不是策略模型单方面答的那部分。
      if (state.lastLlm) state.lastLlm.keys = keys
    } catch (e) {
      state.lastLlm = { at: Date.now(), query: aliases.join(" | "), error: String((e && e.message) || e) }
    }
  }
  // 判为「不是同一个模型」的键记下来，定时同步时不必重问。
  const rejected = keys.length ? allKeys.filter((k) => !keys.includes(k)) : []
  return { q: String(query || "").trim(), name, aliases, keys, id: groupId(keys[0] || aliases[0] || "model"), rejected }
}

// mergeNewKeys: 定时同步时，网关里出现了组还没见过的键（新供应商/新模型），
// 只把这些新键交给策略模型判断，判为同款的并进组；判为不是的记进 rejected。
async function mergeNewKeys(state, w, providers) {
  if (!(state.llm && state.llm.url)) return
  const opts = { blacklist: w.exclude || {} }
  const index = keyIndex(providers, opts)
  const known = new Set(w.keys || [])
  const rejected = new Set(w.rejected || [])
  const fresh = index.filter((x) => !known.has(x.key) && !rejected.has(x.key))
  if (!fresh.length) return
  const out = await askModel(state, w.aliases || splitAliases(w.q), fresh)
  if (!out) return
  // 策略模型答了「都不是」也算答了：全部记进 rejected，否则每轮同步都重问一遍。
  const m = applyMerge(out.keys, w.keys, fresh.map((x) => x.key))
  w.keys = m.keys
  w.rejected = [...new Set([...(w.rejected || []), ...m.rejected])]
  if (m.added.length) w.mergedAt = Date.now()
  state.lastMerge = { at: Date.now(), query: (w.aliases || []).join(" | "), checked: fresh.length, added: m.added }
  return m.added.length
}

// ---- 组维护（需求②③④） ---------------------------------------------------

function defaultGroup(g, opts) {
  const d = opts || {}
  return {
    id: groupId(g.key),
    name: "magpie-auto-group/" + g.name,
    note: "由 " + PLUGIN + " 自动维护",
    members: g.members.map((m) => m.provider + "/" + m.model),
    routing: d.routing || ROUTING,
    affinity: d.affinity === undefined ? "session" : d.affinity,
    firstToken: d.firstToken === undefined ? 60 : Number(d.firstToken),
    context: d.context === undefined ? 0 : Number(d.context),
    sink: d.sink === undefined ? true : !!d.sink,
    unlists: d.unlists === undefined ? true : !!d.unlists,
  }
}

// 只维护用户点名的模型：wanted 里每项，找到就建/补成员，找不到就跳过。
async function syncGroups(state) {
  const [providers, groups] = await Promise.all([readProviders(state), readGroups()])
  const existing = new Map(groups.map((g) => [g.id, g]))
  const added = [], updated = [], missing = []

  for (const w of state.wanted) {
    // 排除是按组配的：每个组的模型不同，要排除的供应商也不同。
    const opts = { blacklist: w.exclude || {} }
    // 每轮都按别名重新匹配：新供应商只要叫法命中其中一个别名，就自动进组。
    const aliased = aliasKeys(providers, w.aliases || splitAliases(w.q), opts)
    if (aliased.length) w.keys = [...new Set([...w.keys, ...aliased])]
    // 别名没覆盖到的新键（别的供应商换了叫法）交给策略模型判断，判同款就并进来。
    await mergeNewKeys(state, w, providers).catch((e) => console.error("[auto-group] merge:", e.message))
    const g = groupByModel(providers, w.keys, opts)
    if (!g) { missing.push(w.q || w.id); continue }
    const want = defaultGroup(g, state.groupDefaults)
    want.id = w.id
    // 组名用用户写的第一个叫法：组里有 1017 和非 1017 时，取成员名会误导。
    want.name = "magpie-auto-group/" + (w.name || (w.aliases && w.aliases[0]) || g.name)
    const have = existing.get(want.id)
    if (!have) {
      await web("/api/groups/save", { method: "POST", body: JSON.stringify(want) })
      added.push(want.id)
      continue
    }
    // 后续新增的供应商自动追加；已有成员（含 :high 之类的档位后缀）原样保留，
    // 但被这个组排除的供应商、以及供应商已经不再提供的废弃模型要从成员里拿掉。
    const excluded = (m) => (w.exclude || {})[String(m).split("/")[0]] === true
    const stale = new Set(staleMembers(have.members || [], providers))
    const drop = (m) => excluded(m) || stale.has(m)
    const baseOf = (m) => String(m).replace(/:[a-z]+$/, "")
    const haveByBase = new Map((have.members || []).map((m) => [baseOf(m), m]))
    const haveMembers = new Set(haveByBase.keys())
    let members
    if (w.replace) {
      // 改模型名单：按新名单重算，但原有成员保持原来的顺序（少动），新命中的排在后面；
      // 已排除的供应商仍在原成员上过滤掉，成员上已有的 :档位 后缀也保留。
      const wanted = new Set(want.members)
      const old = (have.members || []).filter((m) => !drop(m) && wanted.has(baseOf(m)))
      const oldBases = new Set(old.map(baseOf))
      members = [...old, ...want.members.filter((m) => !oldBases.has(m))]
    } else {
      // 平时只追加、不删：已有成员原样保留，再补新命中的、扣掉被这个组排除的和已废弃的。
      const keep = (have.members || []).filter((m) => !drop(m))
      const add = want.members.filter((m) => !haveMembers.has(m))
      members = [...keep, ...add]
    }
    // 用户在 magpie 里改过的名字保留；只有自动生成的名字才跟着叫法更新。
    if (have.name && !String(have.name).startsWith("magpie-auto-group/")) want.name = have.name
    const renamed = !!have.name && have.name !== want.name
    const sameMembers = members.length === (have.members || []).length && members.every((m, i) => m === have.members[i])
    if (!sameMembers || renamed) {
      await web("/api/groups/save", {
        method: "POST",
        body: JSON.stringify({ ...want, name: want.name, members }),
      })
      const before = new Set(have.members || [])
      updated.push({
        id: want.id,
        added: members.filter((m) => !before.has(m)).length,
        removed: (have.members || []).filter((m) => !members.includes(m)).length,
        stale: (have.members || []).filter((m) => stale.has(m)),
      })
    }
  }

  const pruned = updated.flatMap((u) => u.stale || [])
  state.lastSync = { at: Date.now(), wanted: state.wanted.length, added: added.length, updated: updated.length, missing, pruned }
  saveState(state)
  return { added, updated, missing }
}

async function deleteGroup(state, id) {
  // 组可能已经不在（用户先在 magpie 里删了），那不是错误：仍然从维护列表移除。
  await web("/api/groups/delete", { method: "POST", body: JSON.stringify({ ids: [id] }) }).catch((e) => {
    if (!/no group/.test(String((e && e.message) || e))) throw e
  })
  state.wanted = state.wanted.filter((w) => w.id !== id)
  saveState(state)
  return id
}

// ---- bili 同步（需求⑤） ---------------------------------------------------

async function syncBili(state) {
  const b = state.bili
  const base = String(b.url || "").replace(/\/+$/, "")
  if (!base) throw new Error("还没有配置 bili 地址")

  const r = await fetch(gatewayBase() + "/v1/models", { signal: AbortSignal.timeout(30000) })
  if (!r.ok) throw new Error("GET /v1/models → " + r.status)
  const models = await r.json()
  const want = {}
  for (const m of models.data || []) {
    const ctx = Number(m.context_window || m.context_length || 0)
    if (!ctx || !m.id) continue
    want[m.id] = { context: ctx, output: Number(m.max_output_tokens || 0) }
  }

  // bili 的 providers 是整体替换：必须先读、只改目标上游、再写回。
  const cfgRes = await fetch(base + "/__bili/config", { signal: AbortSignal.timeout(30000) })
  if (!cfgRes.ok) throw new Error("GET /__bili/config → " + cfgRes.status)
  const cfg = await cfgRes.json()
  const providers = cfg.providers || {}
  const target = b.upstream || Object.keys(providers)[0]
  if (!target || !providers[target]) throw new Error("bili 配置里没有上游 " + (target || "(空)"))

  const before = providers[target].models || {}
  // 只增改：先铺开已有项，再覆盖本次同步到的（不删 bili 里用户自己加的模型）。
  const merged = { ...before }
  for (const [k, v] of Object.entries(want)) merged[k] = { ...(before[k] || {}), ...v }
  providers[target].models = merged

  const put = await fetch(base + "/__bili/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providers }),
    signal: AbortSignal.timeout(30000),
  })
  if (!put.ok) throw new Error("PUT /__bili/config → " + put.status + " " + (await put.text()).slice(0, 200))
  await fetch(base + "/__bili/config/reload", { method: "POST", signal: AbortSignal.timeout(15000) }).catch(() => {})

  state.lastBili = {
    at: Date.now(),
    upstream: target,
    models: Object.keys(merged).length,
    added: Object.keys(merged).filter((k) => !before[k]).length,
    removed: Object.keys(before).filter((k) => !merged[k]).length,
  }
  saveState(state)
  return state.lastBili
}

// ---- 后台循环 ------------------------------------------------------------

let looping = false
async function loop() {
  if (looping) return
  looping = true
  try {
    const state = loadState()
    const every = Math.max(30, Number(state.bili.everySeconds) || 300) * 1000
    await syncGroups(state).catch((e) => console.error("[auto-group] sync:", e.message))
    if (state.bili.url && state.bili.on) {
      await syncBili(state).catch((e) => console.error("[auto-group] bili:", e.message))
    }
    setTimeout(loop, every).unref?.()
  } finally {
    looping = false
  }
}

// ---- HTTP -----------------------------------------------------------------

function hostOK(req, port) {
  const h = String(req.headers.host || "")
  return h === "127.0.0.1:" + port || h === "localhost:" + port
}

function originOK(req) {
  // 沙盒 frame 的请求带 Origin: null，导航不带 Origin；其它站点一律拒。
  const o = req.headers.origin
  return o === undefined || o === "null"
}

function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  res.writeHead(code, {
    "content-type": type || "application/json; charset=utf-8",
    "content-length": buf.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  })
  res.end(buf)
}

function json(res, code, v) {
  send(res, code, JSON.stringify(v), "application/json; charset=utf-8")
}

// candidatesOf: 一个组可选的供应商（提供该组任一模型键的那些），
// 已排除的也列出来，页面上才能恢复。
function candidatesOf(providers, keys, exclude) {
  const want = new Set(keys || [])
  const out = []
  for (const p of providers || []) {
    if (!p || !p.id || p.off === true) continue
    const m = (p.models || []).find((x) => x && x.on !== false && want.has(modelKey(x)))
    if (!m) continue
    out.push({ id: p.id, name: p.name || p.id, model: m.id, excluded: (exclude || {})[p.id] === true })
  }
  return out
}

async function snapshot(state) {
  const [providers, groups] = await Promise.all([readProviders(state), readGroups()])
  const found = []
  for (const w of state.wanted) {
    const opts = { blacklist: w.exclude || {} }
    // 显示用别名 + 策略模型并进来的键，跟 syncGroups 的成员保持一致。
    const keys = [...new Set([...(w.keys || []), ...aliasKeys(providers, w.aliases || splitAliases(w.q), {})])]
    const g = groupByModel(providers, keys, opts)
    const have = groups.find((x) => x.id === w.id)
    found.push({
      id: w.id,
      q: w.q || "",
      aliases: w.aliases || splitAliases(w.q),
      name: "magpie-auto-group/" + (w.name || (w.aliases && w.aliases[0]) || w.q || w.id),
      keys,
      members: g ? g.members.map((m) => m.provider + "/" + m.model) : [],
      exists: !!have,
      groupMembers: have ? (have.members || []).length : 0,
      routing: have ? have.routing : "",
      // 这个组能选来排除的供应商：提供它的模型（哪怕已被排除，也列出来好恢复）。
      candidates: candidatesOf(providers, keys, w.exclude || {}),
    })
  }
  return {
    version: VERSION,
    routing: ROUTING,
    web: webBase(),
    gateway: gatewayBase(),
    found,
    state: {
      wanted: state.wanted,
      bili: state.bili,
      groupDefaults: state.groupDefaults,
      lastSync: state.lastSync,
      lastEdit: state.lastEdit,
      lastBili: state.lastBili,
      llm: state.llm,
      lastLlm: state.lastLlm,
      lastMerge: state.lastMerge,
      lastError: state.lastError,
    },
  }
}

// magpie 连不上时页面仍要能开：返回带错误的快照，而不是 500 白屏。
async function safeSnapshot(state) {
  try {
    return await snapshot(state)
  } catch (e) {
    return {
      version: VERSION,
      routing: ROUTING,
      web: webBase(),
      gateway: gatewayBase(),
      providers: [],
      found: [],
      state: { ...state, lastError: String((e && e.message) || e) },
    }
  }
}

async function handle(req, res, port) {
  if (!originOK(req)) return json(res, 403, { error: "only this plugin's page may call the service" })
  if (!hostOK(req, port)) return json(res, 403, { error: "invalid host" })

  const url = new URL(req.url, "http://127.0.0.1")
  const p = url.pathname
  const q = url.searchParams

  try {
    // 所有动作都是 GET + 跳回首页：沙盒 frame 没有 allow-forms，也不能 fetch。
    if (p === "/add") {
      const state = loadState()
      const providers = await readProviders(state)
      const w = await resolveWanted(state, q.get("model"), providers)
      if (w.keys.length) {
        // 同一模型再添加别的叫法：并进已有的那一项，而不是建第二个组。
        const same = state.wanted.find((x) => x.id === w.id)
        if (same) {
          same.aliases = [...new Set([...(same.aliases || []), ...w.aliases])]
          // 叫法变了，之前判否的键要重新问一遍（新叫法可能正好是它）。
          same.rejected = []
        }
        else state.wanted.push(w)
        saveState(state)
        await syncGroups(state)
        return back(res)
      }
      // 没命中时把网关里相近的键列出来，用户照着补一个 | 叫法就能建组。
      const near = nearMiss(providers, w.aliases[0] || "", {}).slice(0, 8)
      return back(
        res,
        "没找到模型 " + (q.get("model") || "") + (near.length ? "。网关里相近的有：" + near.join("、") + "（用 | 把要的写上）" : "，网关里没有相近的键")
      )
    }
    if (p === "/edit") {
      const state = loadState()
      const id = String(q.get("group") || "")
      const w = state.wanted.find((x) => x.id === id)
      if (!w) return back(res, "no group " + id)
      const text = String(q.get("model") || "").trim()
      if (!text) return back(res, "模型名不能为空")
      const providers = await readProviders(state)
      const next = await resolveWanted(state, text, providers)
      if (!next.keys.length) {
        const near = nearMiss(providers, next.aliases[0] || "", {}).slice(0, 8)
        return back(
          res,
          "没找到模型 " + text + (near.length ? "。网关里相近的有：" + near.join("、") + "（用 | 把要的写上）" : "，网关里没有相近的键")
        )
      }
      // 新名单至少要能凑出 2 个可用供应商，否则更新会把组掏空。
      const g = groupByModel(providers, next.keys, { blacklist: w.exclude || {} })
      if (!g) return back(res, "新模型名单 " + text + " 命中的可用供应商不足 2 个，没有更新")
      // 组 id、路由规则和排除名单都不动；先冻结现有的显示名，改叫法时组名不被带着变。
      const groups = await readGroups()
      const have = groups.find((x) => x.id === id)
      if (have && have.name) {
        const pfx = "magpie-auto-group/"
        w.name = String(have.name).startsWith(pfx) ? String(have.name).slice(pfx.length) : String(have.name)
      }
      w.q = next.q
      w.aliases = next.aliases
      w.keys = next.keys
      w.rejected = next.rejected
      w.replace = true // 这次按新名单重算成员，之后仍按老规则只追加
      saveState(state)
      try {
        const r = await syncGroups(state)
        state.lastEdit = { at: Date.now(), id, model: text, updated: r.updated.length }
      } finally {
        w.replace = false
        saveState(state)
      }
      return back(res)
    }
    if (p === "/remove") {
      const state = loadState()
      const id = String(q.get("id") || "")
      await deleteGroup(state, id)
      return back(res)
    }
    if (p === "/sync") {
      const state = loadState()
      await syncGroups(state)
      return back(res)
    }
    if (p === "/exclude") {
      const state = loadState()
      const w = state.wanted.find((x) => x.id === String(q.get("group") || ""))
      if (!w) return back(res, "no group " + (q.get("group") || ""))
      const id = String(q.get("provider") || "")
      w.exclude = w.exclude || {}
      if (q.get("on") === "1") w.exclude[id] = true
      else delete w.exclude[id]
      saveState(state)
      await syncGroups(state)
      return back(res)
    }
    if (p === "/bili") {
      const state = loadState()
      state.bili = {
        ...state.bili,
        url: String(q.get("url") || "").trim(),
        upstream: String(q.get("upstream") || "").trim(),
        everySeconds: Math.max(30, Number(q.get("every")) || 300),
        on: q.get("on") === "1",
      }
      saveState(state)
      return back(res)
    }
    if (p === "/llm") {
      const state = loadState()
      state.llm = {
        url: String(q.get("url") || "").trim(),
        model: String(q.get("model") || "").trim(),
        key: String(q.get("key") || "").trim(),
      }
      saveState(state)
      return back(res)
    }
    if (p === "/bili/sync") {
      const state = loadState()
      try {
        await syncBili(state)
        state.lastError = ""
      } catch (e) {
        state.lastError = String((e && e.message) || e)
      }
      saveState(state)
      return back(res)
    }
    if (p === "/api/state") return json(res, 200, await safeSnapshot(loadState()))
    if (p === "/" || p === "/index.html") return send(res, 200, pageHTML(await safeSnapshot(loadState()), q), "text/html; charset=utf-8")
    return json(res, 404, { error: "no " + req.method + " " + p })
  } catch (e) {
    return json(res, 500, { error: String((e && e.message) || e) })
  }
}

function back(res, err) {
  res.writeHead(303, { location: err ? "./?err=" + encodeURIComponent(err) : "./", "cache-control": "no-store" })
  res.end()
}

let server = null
export const _internal = { pageHTML, snapshot, candidatesOf, syncGroups, resolveWanted }

export async function startServer(opts) {
  const o = opts || {}
  if (server) return server.address().port
  const want = Number(o.port) || Number(process.env.PORT) || DEFAULT_PORT
  server = createServer((req, res) => {
    handle(req, res, server.address().port).catch((e) => json(res, 500, { error: String(e) }))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(want, "127.0.0.1", resolve)
  })
  // 开机跑一次，之后按 bili.everySeconds（最小 30s）
  setTimeout(loop, 1500).unref?.()
  return server.address().port
}

// ---- UI ------------------------------------------------------------------

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
}

function pageHTML(d, q) {
  const err = q.get("err") || d.state.lastError || ""
  const lang = String(q.get("lang") || "zh").startsWith("zh") ? "zh" : "en"
  const zh = lang === "zh"
  const t = (a, b) => (zh ? a : b)
  const theme = q.get("theme") === "dark" ? "dark" : q.get("theme") === "light" ? "light" : ""
  const b = d.state.bili || {}
  const s = d.state.lastSync
  const lb = d.state.lastBili
  const lm = d.state.lastLlm
  const lg = d.state.lastMerge
  const lc = d.state.llm || {}
  const codes = (list) => (list || []).map((k) => `<code class="k">${esc(k)}</code>`).join(" ")
  const when = (ms) => new Date(ms).toLocaleString()

  const llmNote = !lm
    ? `<span class="mut">${t("还没用过策略模型", "strategy model not used yet")}</span>`
    : lm.error
      ? `<span class="bad">${t("上次失败", "last failed")} ${when(lm.at)} · ${esc(lm.query || "")} · ${esc(lm.error)}</span>`
      : `${t("上次", "last")} ${when(lm.at)} · <code>${esc(lm.kind)}</code> ${esc(lm.model || "")} · ${esc(lm.query || "")} → ${codes(lm.keys) || `<span class="mut">${t("没有同款", "none")}</span>`}`
  const mergeNote = lg
    ? `${t("定时检查", "background check")} ${when(lg.at)} · ${esc(lg.query || "")} · ${t("查了 " + lg.checked + " 个新键", "checked " + lg.checked + " new keys")} → ${codes(lg.added) || `<span class="mut">${t("没有新的同款模型", "no new matches")}</span>`}`
    : ""

  const groupCards = d.found.length
    ? d.found.map((f) => {
      const cands = f.candidates || []
      const excluded = cands.filter((c) => c.excluded)
      const candRows = cands.map((c) =>
        `<div class="cand${c.excluded ? " off" : ""}">` +
        `<div class="cand-main"><span class="pname">${esc(c.name)}</span>${c.model ? `<code>${esc(c.model)}</code>` : ""}</div>` +
        `<a class="act sm${c.excluded ? "" : " on"}" href="exclude?group=${encodeURIComponent(f.id)}&provider=${encodeURIComponent(c.id)}&on=${c.excluded ? 0 : 1}">${c.excluded ? t("恢复", "restore") : t("排除", "exclude")}</a>` +
        `</div>`
      ).join("")
      return `<section class="card group">
  <div class="ghead">
    <div class="gtitle"><span class="gname">${esc(f.name)}</span>
      ${f.exists ? `<span class="pill ok">${t("已建", "built")}</span>` : `<span class="pill warn">${t("待建", "pending")}</span>`}
      <span class="pill">${f.members.length} ${t("个成员", "members")}</span>
      ${excluded.length ? `<span class="pill warn">${t("排除 " + excluded.length, excluded.length + " excluded")}</span>` : ""}
    </div>
    <div class="gactions">
      <button class="act" data-edit="${esc(f.id)}" data-name="${esc(f.name)}" data-model="${esc((f.aliases || []).join(" | ") || f.q || "")}">${t("更新", "update")}</button>
      <button class="act danger" data-del="${esc(f.id)}" data-name="${esc(f.name)}">${t("删除", "delete")}</button>
    </div>
  </div>
  <div class="gmeta"><code>${esc(f.id)}</code>${f.aliases && f.aliases.length > 1 ? ` · ${t("叫法", "names")} ${codes(f.aliases)}` : ""}</div>
  <div class="chips">${f.members.length ? f.members.map((m) => `<span class="chip">${esc(m)}</span>`).join("") : `<span class="mut sm">${t("当前没有 2 个以上已启用供应商提供它", "no longer offered by 2+ enabled providers")}</span>`}</div>
  <details class="excl"${excluded.length ? " open" : ""}>
    <summary>${t("排除供应商", "exclude providers")}<span class="mut sm"> · ${t("这个组不用的供应商", "providers this group should not use")}</span></summary>
    <div class="cands">${candRows || `<div class="mut sm">${t("没有可选的供应商", "no providers to choose")}</div>`}</div>
  </details>
</section>`
    }).join("")
    : `<div class="card empty">${t("还没有维护任何模型。在上面输入模型名添加。", "Nothing maintained yet. Add a model name above.")}</div>`

  return `<!doctype html>
<html lang="${lang}"${theme ? ` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t("自动路由组", "Auto Group")}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--mut:#6b7280;--bd:#e5e7eb;--card:#fafafa;--sunk:#f3f4f6;--pri:#2563eb;--ok:#15803d;--warn:#a16207;--err:#b91c1c;--r:10px}
@media (prefers-color-scheme:dark){:root{--bg:#16181c;--fg:#e8eaed;--mut:#9aa0a6;--bd:#2c3036;--card:#1c1f24;--sunk:#232730;--pri:#5b8dff;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}}
[data-theme=dark]{--bg:#16181c;--fg:#e8eaed;--mut:#9aa0a6;--bd:#2c3036;--card:#1c1f24;--sunk:#232730;--pri:#5b8dff;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}
[data-theme=light]{--bg:#fff;--fg:#1b1b1b;--mut:#6b7280;--bd:#e5e7eb;--card:#fafafa;--sunk:#f3f4f6;--pri:#2563eb;--ok:#15803d;--warn:#a16207;--err:#b91c1c}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,-apple-system,"Segoe UI","Noto Sans SC",sans-serif}
header{position:sticky;top:0;z-index:5;display:flex;gap:.75em;align-items:center;flex-wrap:wrap;padding:.85em 1.15em;background:var(--bg);border-bottom:1px solid var(--bd)}
h1{font-size:15px;margin:0;font-weight:650;letter-spacing:.01em}
h2{font-size:13px;margin:0;font-weight:600}
main{padding:1.1em;max-width:62em;margin:0 auto}
.card{background:var(--card);border:1px solid var(--bd);border-radius:var(--r);padding:1em 1.1em;margin-bottom:.9em}
.card>h2{margin-bottom:.15em}
.card>.lead{color:var(--mut);font-size:12.5px;margin:.2em 0 .9em;max-width:52em}
.stack{display:flex;flex-direction:column;gap:.55em}
.row{display:flex;gap:.55em;align-items:center;flex-wrap:wrap}
.field{display:flex;flex-direction:column;gap:.25em}
.field label{font-size:11.5px;color:var(--mut)}
input[type=text],input[type=number]{font:inherit;font-size:13px;padding:.42em .6em;border:1px solid var(--bd);border-radius:7px;background:var(--bg);color:var(--fg);width:100%}
input:focus-visible{outline:2px solid color-mix(in oklab,var(--pri) 45%,transparent);outline-offset:1px}
input[type=text]{min-width:0}
.grow{flex:1 1 16em}
.grid3{display:grid;grid-template-columns:1.4fr 1fr 1fr auto;gap:.6em;align-items:end}
@media (max-width:640px){.grid3{grid-template-columns:1fr}}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
code.k{display:inline-block;background:var(--sunk);border:1px solid var(--bd);border-radius:4px;padding:0 .3em;margin:.1em .12em}
.mut{color:var(--mut)}
.sm{font-size:12px}
.bad{color:var(--err);font-size:12px}
.act{display:inline-flex;align-items:center;gap:.35em;font:inherit;font-size:12.5px;line-height:1.2;padding:.36em .75em;border:1px solid var(--bd);background:var(--bg);color:var(--fg);border-radius:7px;text-decoration:none;cursor:pointer;white-space:nowrap;transition:background .12s,border-color .12s}
.act:hover{border-color:color-mix(in oklab,var(--pri) 45%,var(--bd))}
.act.on{border-color:color-mix(in oklab,var(--pri) 55%,var(--bd));color:var(--pri)}
.act.pri{background:var(--pri);border-color:var(--pri);color:#fff}
.act.pri:hover{filter:brightness(1.06)}
.act.danger{color:var(--err);border-color:color-mix(in oklab,var(--err) 35%,var(--bd))}
.act.danger:hover{background:color-mix(in oklab,var(--err) 10%,transparent)}
.act[disabled]{opacity:.55;cursor:progress}
.pill{display:inline-block;font-size:11px;line-height:1.5;padding:.06em .5em;border-radius:999px;border:1px solid var(--bd);color:var(--mut);white-space:nowrap}
.pill.ok{border-color:color-mix(in oklab,var(--ok) 50%,var(--bd));color:var(--ok)}
.pill.warn{border-color:color-mix(in oklab,var(--warn) 50%,var(--bd));color:var(--warn)}
.group .ghead{display:flex;gap:.6em;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}
.gtitle{display:flex;gap:.45em;align-items:center;flex-wrap:wrap;min-width:0}
.gname{font-size:14px;font-weight:650}
.gactions{display:flex;gap:.4em;flex-wrap:wrap}
.gmeta{color:var(--mut);font-size:12px;margin:.35em 0 .7em;word-break:break-all}
.chips{display:flex;flex-wrap:wrap;gap:.35em}
.chip{display:inline-block;background:var(--sunk);border:1px solid var(--bd);border-radius:6px;padding:.14em .5em;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
details.excl{margin-top:.85em;border-top:1px dashed var(--bd);padding-top:.55em}
details.excl>summary{cursor:pointer;font-size:12.5px;font-weight:550;list-style:none;display:flex;align-items:center;gap:.4em}
details.excl>summary::-webkit-details-marker{display:none}
details.excl>summary::before{content:"▸";color:var(--mut);font-size:11px}
details.excl[open]>summary::before{content:"▾"}
.cands{display:grid;grid-template-columns:repeat(auto-fill,minmax(19em,1fr));gap:.45em;margin-top:.6em}
.cand{display:flex;align-items:center;justify-content:space-between;gap:.6em;background:var(--bg);border:1px solid var(--bd);border-radius:8px;padding:.45em .6em}
.cand.off{opacity:.62;border-style:dashed}
.cand-main{display:flex;flex-direction:column;gap:.1em;min-width:0}
.cand-main code{color:var(--mut);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pname{font-size:12.5px;font-weight:550}
.empty{color:var(--mut);text-align:center;padding:1.6em 1em}
.foot{display:flex;gap:.5em;align-items:center;flex-wrap:wrap;margin-top:.9em}
dl{display:grid;grid-template-columns:auto 1fr;gap:.3em 1em;margin:0;font-size:12.5px}
dt{color:var(--mut);white-space:nowrap}
dd{margin:0}
details.help{margin-top:.7em}
details.help>summary{cursor:pointer;font-size:12px;color:var(--mut);list-style:none}
details.help>summary::before{content:"▸ "}
details.help[open]>summary::before{content:"▾ "}
/* 处理中的遮罩：按钮点下去立刻有反馈，导航慢也不会像没反应。 */
#busy{position:fixed;inset:0;z-index:50;display:none;align-items:center;justify-content:center;background:color-mix(in oklab,var(--bg) 72%,transparent);backdrop-filter:blur(1.5px)}
#busy.on{display:flex}
#busy .box{display:flex;align-items:center;gap:.7em;background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:.9em 1.2em;box-shadow:0 8px 30px rgba(0,0,0,.12);font-size:13px}
.spin{width:16px;height:16px;border:2px solid var(--bd);border-top-color:var(--pri);border-radius:50%;animation:sp .7s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
/* 删除确认：沙盒 frame 没有 allow-modals，confirm() 恒 false，所以自己画。 */
dialog{border:1px solid var(--bd);border-radius:12px;background:var(--card);color:var(--fg);padding:0;max-width:26em;width:calc(100% - 2em)}
dialog::backdrop{background:rgba(0,0,0,.35)}
.dlg{padding:1.1em 1.2em}
.dlg h3{margin:0 0 .4em;font-size:14px}
.dlg p{margin:0 0 1em;font-size:12.5px;color:var(--mut);word-break:break-all}
.dlg .row{justify-content:flex-end}
.dlg input{margin:.1em 0 .9em}
</style>
</head>
<body>
<header>
  <h1>${t("自动路由组", "Auto Group")}</h1>
  <span class="mut sm">v${esc(d.version)}</span>
  <span class="pill"><code>${esc(d.routing)}</code></span>
</header>
<main>
${err ? `<div class="card"><div class="bad">${esc(err)}</div></div>` : ""}

<section class="card">
  <h2>${t("添加模型", "Add a model")}</h2>
  <p class="lead">${t("输入模型名，把所有已启用供应商里提供它的自动建成一个路由组；之后新增的供应商会自动追加。", "Enter a model name: every enabled provider offering it becomes one routing group, and providers added later join automatically.")}</p>
  <div class="row">
    <input type="text" id="model" class="grow" placeholder="${t("模型名，多个用 | 分开", "model names, separated by |")}" autocomplete="off">
    <button class="act pri" id="add">${t("添加并建组", "add & build")}</button>
  </div>
  <details class="help"><summary>${t("同一模型不同叫法怎么写", "how to write different vendor names")}</summary>
    <p class="mut sm" style="margin:.4em 0 0">${t("用 | 把几种叫法都写上，例如 <code>deepseek-v4.1-flash | deepseek-v41-flash</code>；命中任何一个叫法的供应商都会进同一个组。组 id 取第一个叫法，所以把最常见的写在最前面。", "Write each name separated by |, e.g. <code>deepseek-v4.1-flash | deepseek-v41-flash</code>; a provider matching any of them joins the same group. The group id comes from the first name, so put the usual one first.")}</p>
  </details>
</section>

<section class="card">
  <h2>${t("维护中的自动组", "Maintained groups")}</h2>
  <p class="lead">${t("每个组可以单独排除供应商：这个模型在不同供应商里要排查掉的不一样。排除只影响这个组，不会关闭供应商。", "Each group excludes providers on its own: what to skip differs per model. Excluding only affects this group; the provider itself stays on.")}</p>
  <div class="stack">${groupCards}</div>
  <div class="foot">
    <a class="act" href="sync" data-busy="${t("正在同步组，可能还要问策略模型…", "syncing groups, may ask the strategy model…")}">${t("立即同步", "sync now")}</a>
    <span class="mut sm">${s ? t("上次 " + when(s.at) + " · 新增 " + s.added + " · 追加 " + s.updated + (s.pruned && s.pruned.length ? " · 清掉废弃 " + s.pruned.length : "") + (s.missing && s.missing.length ? " · 暂不可用 " + s.missing.length : ""), "last " + when(s.at) + " · added " + s.added + " · updated " + s.updated + (s.pruned && s.pruned.length ? " · pruned " + s.pruned.length : "") + (s.missing && s.missing.length ? " · unavailable " + s.missing.length : "")) : t("还没同步过", "never synced")}</span>
  </div>
</section>

<section class="card">
  <h2>${t("策略模型（可选）", "Strategy model (optional)")}</h2>
  <p class="lead">${t("配上之后，上面写的每个叫法都会和网关里所有模型键一起交给它判断，由它决定哪些键是同一个底层模型；没配就只用名称匹配。支持 d3（如 <code>http://your-host:4101</code>）与 OpenAI 兼容（如 <code>http://your-host:4102/v1</code>），地址可省 /v1。", "When set, every name above is judged against all gateway model keys by this model, which decides which keys are the same underlying model; without it only name matching is used. Works with d3 (e.g. <code>http://your-host:4101</code>) and OpenAI-compatible endpoints (e.g. <code>http://your-host:4102/v1</code>); /v1 may be omitted.")}</p>
  <div class="grid3">
    <div class="field"><label>${t("地址", "address")}</label><input type="text" id="lurl" value="${esc(lc.url || "")}" placeholder="http://your-host:4101"></div>
    <div class="field"><label>${t("模型（留空取第一个）", "model (first if empty)")}</label><input type="text" id="lmodel" value="${esc(lc.model || "")}"></div>
    <div class="field"><label>${t("api key（可选）", "api key (optional)")}</label><input type="text" id="lkey" value="${esc(lc.key || "")}"></div>
    <button class="act pri" id="lsave">${t("保存", "save")}</button>
  </div>
  <p class="mut sm" style="margin:.8em 0 0">${llmNote}${mergeNote ? `<br>${mergeNote}` : ""}</p>
</section>

<section class="card">
  <h2>billion-context ${t("同步", "sync")}</h2>
  <p class="lead">${t("把 magpie 的 /v1/models 合并进 bili 该上游的 models 表（不删已有项），随后调用 /__bili/config/reload。", "Merges magpie's /v1/models into that bili upstream's model table (nothing existing is removed), then calls /__bili/config/reload.")}</p>
  <div class="grid3">
    <div class="field"><label>${t("bili 地址", "bili address")}</label><input type="text" id="burl" value="${esc(b.url || "")}" placeholder="http://your-host:8788"></div>
    <div class="field"><label>${t("上游键（留空取第一个）", "upstream key (first if empty)")}</label><input type="text" id="bup" value="${esc(b.upstream || "")}"></div>
    <div class="field"><label>${t("间隔秒", "every (s)")}</label><input type="number" id="bevery" min="30" step="30" value="${Number(b.everySeconds) || 300}"></div>
    <button class="act pri" id="bsave">${t("保存", "save")}</button>
  </div>
  <div class="foot">
    <label class="mut sm"><input type="checkbox" id="bon"${b.on ? " checked" : ""}> ${t("定时同步", "on a timer")}</label>
    <a class="act" href="bili/sync" data-busy="${t("正在同步到 bili…", "syncing to bili…")}">${t("立即同步一次", "sync once")}</a>
    <span class="mut sm">${lb ? t("上次 " + when(lb.at) + " · " + lb.models + " 个模型 (+" + lb.added + " / -" + lb.removed + ")", "last " + when(lb.at) + " · " + lb.models + " models (+" + lb.added + " / -" + lb.removed + ")") : t("还没同步过", "never synced")}</span>
  </div>
</section>

<details class="card help" style="padding:.9em 1.1em">
  <summary style="font-weight:600;font-size:13px;color:var(--fg)">${t("关于策略", "About the strategy")}</summary>
  <dl style="margin-top:.7em">
    <dt>${t("策略", "strategy")}</dt><dd><code>${esc(d.routing)}</code> — ${t("无限火力：免费额度快到期 → 免费额度 → 5 小时用量快到期 → 5 小时用量 → 永久额度", "unlimited: expiring free quota → free quota → expiring 5h window → 5h window → permanent")}</dd>
    <dt>gateway</dt><dd><code>${esc(d.gateway)}</code></dd>
  </dl>
  <p class="mut sm" style="margin:.7em 0 0">${t("策略跑在 magpie 的 moejs 里，只拿得到每个 seat 的 key / used / soon / pace / tokens / resting，没有免费额度与窗口类型字段，所以按 soon（各窗口重置点）近似分档：≤6h 视为 5 小时窗，≤24h 视为免费额度快到期。", "The strategy runs inside magpie's moejs and only sees each seat's key / used / soon / pace / tokens / resting — no free-quota or window-type field. Tiers are approximated from soon (each window's reset): ≤6h is the 5h window, ≤24h is expiring free quota.")}</p>
</details>
</main>

<div id="busy"><div class="box"><span class="spin"></span><span id="busytext">${t("处理中…", "working…")}</span></div></div>

<dialog id="del">
  <div class="dlg">
    <h3>${t("删除这个自动组？", "Delete this auto group?")}</h3>
    <p id="delname"></p>
    <p class="sm">${t("删除后不再自动维护它。", "It will no longer be maintained automatically.")}</p>
    <div class="row"><button class="act" id="delno">${t("取消", "cancel")}</button><button class="act danger" id="delyes">${t("删除", "delete")}</button></div>
  </div>
</dialog>

<dialog id="edit">
  <div class="dlg">
    <h3>${t("更新模型名单", "Update model names")}</h3>
    <p id="editname"></p>
    <p class="sm">${t("改这里只重算这个组的路由成员；组 id、名称和已有规则都不动。多个叫法用 | 分开。", "Only this group's members are recomputed; its id, name and existing rules stay unchanged. Separate names with |.")}</p>
    <input type="text" id="editmodel" placeholder="${t("模型名，多个用 | 分开", "model names, separated by |")}" autocomplete="off">
    <div class="row"><button class="act" id="editno">${t("取消", "cancel")}</button><button class="act pri" id="edityes">${t("更新", "update")}</button></div>
  </div>
</dialog>

<script>
// 沙盒 frame 只有 allow-scripts：没有 allow-forms（表单提交会被拦），也不能 fetch。
// 所以动作一律是导航到服务的 GET 路径，服务改完状态 303 跳回首页。
let slow = 0
const busy = (text) => {
  const b = document.getElementById("busy")
  const el = document.getElementById("busytext")
  el.textContent = text || "处理中…"
  b.classList.add("on")
  // 慢请求一直转圈也让人心里没底，过一会儿说明一下还在跑。
  clearTimeout(slow)
  slow = setTimeout(() => { el.textContent = el.textContent + "（还在处理，别关页面）" }, 15000)
}
const go = (u, text) => { busy(text); location.href = u }
// 任何链接/按钮点下去立刻给反馈：慢操作（问策略模型）也不会像没反应。
document.addEventListener("click", (e) => {
  const a = e.target.closest("a.act")
  if (!a || a.getAttribute("href") === null) return
  e.preventDefault()
  go(a.getAttribute("href"), a.getAttribute("data-busy") || undefined)
})
const add = document.getElementById("add")
if (add) add.onclick = () => {
  const v = document.getElementById("model").value.trim()
  if (!v) { document.getElementById("model").focus(); return }
  add.disabled = true
  go("add?model=" + encodeURIComponent(v), "正在建组，策略模型判断中…")
}
const lsave = document.getElementById("lsave")
if (lsave) lsave.onclick = () => {
  const p = new URLSearchParams({
    url: document.getElementById("lurl").value.trim(),
    model: document.getElementById("lmodel").value.trim(),
    key: document.getElementById("lkey").value.trim(),
  })
  go("llm?" + p.toString())
}
const bsave = document.getElementById("bsave")
if (bsave) bsave.onclick = () => {
  const p = new URLSearchParams({
    url: document.getElementById("burl").value.trim(),
    upstream: document.getElementById("bup").value.trim(),
    every: String(Number(document.getElementById("bevery").value) || 300),
    on: document.getElementById("bon").checked ? "1" : "0",
  })
  go("bili?" + p.toString())
}
// 删除：原地弹确认，不再跳到单独的确认页。
const dlg = document.getElementById("del")
let pending = ""
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-del]")
  if (!b) return
  pending = b.getAttribute("data-del")
  document.getElementById("delname").textContent = b.getAttribute("data-name") || pending
  if (dlg.showModal) dlg.showModal()
})
document.getElementById("delno").onclick = () => dlg.close()
document.getElementById("delyes").onclick = () => {
  dlg.close()
  go("remove?id=" + encodeURIComponent(pending) + "&yes=1", "正在删除…")
}
// 更新：原地弹窗改模型名单，只重算成员，不动组 id / 名称 / 规则。
const edlg = document.getElementById("edit")
let epending = ""
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-edit]")
  if (!b) return
  epending = b.getAttribute("data-edit")
  document.getElementById("editname").textContent = b.getAttribute("data-name") || epending
  document.getElementById("editmodel").value = b.getAttribute("data-model") || ""
  if (edlg.showModal) edlg.showModal()
})
document.getElementById("editno").onclick = () => edlg.close()
document.getElementById("edityes").onclick = () => {
  const v = document.getElementById("editmodel").value.trim()
  if (!v) { document.getElementById("editmodel").focus(); return }
  edlg.close()
  go("edit?group=" + encodeURIComponent(epending) + "&model=" + encodeURIComponent(v), "正在更新模型名单，策略模型判断中…")
}
</script>
</body>
</html>`
}
