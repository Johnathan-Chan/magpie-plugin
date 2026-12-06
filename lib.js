// 共享的纯函数：模型匹配、按模型分组、额度分档排序。
// 既被 unlimited.middleware.js（moejs，只能相对导入）用，也被 server.mjs 用。
// 这里不能碰 fetch / process / fs：moejs 里只有 console。

// baseKey: 去掉结尾的日期/快照后缀（-1017、-20250630 这类）。
// deepseek-v4.1-flash 与 deepseek-v4.1-flash-1017 是同一个模型的不同快照，
// 不该因此拆成两个组；5.3 与 5.4 这种版本号必须保留，所以只认「合法月日」的四位尾数
// 和八位 YYYYMMDD。
const DATE_TAIL = /[-._]?(\d{8}|\d{4})$/

export function baseKey(k) {
  const s = String(k || "")
  const m = DATE_TAIL.exec(s)
  if (!m) return s
  const d = m[1]
  if (d.length === 8) return s.slice(0, s.length - 8).replace(/[-._]+$/, "")
  const mm = Number(d.slice(0, 2))
  const dd = Number(d.slice(2))
  return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 ? s.slice(0, s.length - 4).replace(/[-._]+$/, "") : s
}

// normKey: 把一个模型 id 压成可比较的键。deepseek-v4.1-flash / DeepSeek-V4.1-Flash
// / deepseek-ai/DeepSeek-V4.1-Flash 都落到同一个键，因为不同供应商写法不一致。
export function normKey(id) {
  return String(id || "")
    .toLowerCase()
    .replace(/^.*\//, "") // 去掉 modelscope 那种 vendor 前缀
    .replace(/[^a-z0-9]/g, "")
}

// slug: 给人看的 id 片段，保留横线。
export function slug(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
}

// modelKey: 一个模型条目的分组键。merge 是 magpie 自己的同款模型键，最可靠；
// 没有就退回 id 归一化。
export function modelKey(m) {
  if (m && m.merge) return String(m.merge)
  return normKey(m && m.id)
}

// enabledModels: /api/providers 的 providers 数组 → 扁平模型列表，跳过关闭的
// 供应商、关闭的模型和被黑名单的供应商。
export function enabledModels(providers, opts) {
  const o = opts || {}
  const blacklist = o.blacklist || {}
  const out = []
  for (const p of providers || []) {
    if (!p || p.off === true || !p.id) continue
    if (blacklist[p.id] === true) continue
    for (const m of p.models || []) {
      if (!m || m.on === false) continue
      const key = modelKey(m)
      if (!key) continue
      if (Array.isArray(blacklist[key]) && blacklist[key].indexOf(p.id) >= 0) continue
      out.push({
        key,
        provider: p.id,
        providerName: p.name || p.id,
        model: m.id,
        name: m.name || m.id,
        merge: m.merge || "",
        context: Number(m.context) || 0,
        output: Number(m.output) || 0,
      })
    }
  }
  return out
}

// matchModel: 用户输入的模型名 → 命中的分组键。
// 先按 merge 精确/忽略大小写，再按归一化键相等，最后按子串包含。
export function matchModel(providers, query, opts) {
  const q = String(query || "").trim()
  if (!q) return []
  const nq = normKey(q)
  const all = enabledModels(providers, opts)
  const keys = [...new Set(all.map((m) => m.key))]
  // 逐级收紧：原样相等 → 归一化相等 → 子串。命中一级就不再往下，
  // 否则 merge 键和它的归一化形式会同时命中，建出两个组。
  const exact = keys.filter((k) => k.toLowerCase() === q.toLowerCase())
  if (exact.length) return exact
  const normalized = keys.filter((k) => normKey(k) === nq)
  if (normalized.length) return normalized
  return keys.filter((k) => normKey(k).indexOf(nq) >= 0)
}

// groupByModel: 给定分组键（一个键，或策略模型判定为同一模型的几个键），
// 把提供该模型的已启用供应商收成成员。
// 返回 {key, name, members:[{provider, model, context}]} 或 null（成员 < 2）。
export function groupByModel(providers, keys, opts) {
  const want = new Set(Array.isArray(keys) ? keys : [keys])
  const members = []
  let name = ""
  for (const m of enabledModels(providers, opts)) {
    if (!want.has(m.key)) continue
    if (members.some((x) => x.provider === m.provider)) continue
    members.push({ provider: m.provider, providerName: m.providerName, model: m.model, context: m.context })
    if (!name && m.name) name = m.name
  }
  if (members.length < 2) return null
  // 同组内：日期版本新的优先，其次上下文大的优先。
  members.sort((a, b) => versionRank(b.model) - versionRank(a.model) || b.context - a.context)
  const first = Array.isArray(keys) ? keys[0] : keys
  return { key: first, keys: [...want], name: name || first, members }
}

const DATE_SUFFIX = /(?:^|[^0-9])(\d{4})(?:$|[^0-9])/

function versionRank(id) {
  const m = DATE_SUFFIX.exec(String(id || "").toLowerCase())
  return m ? Number(m[1]) : 0
}

// groupId: magpie 的组 id 只能是小写字母数字点和横线，斜杠只能出现在 name 里。
export function groupId(key) {
  return "magpie-auto-group-" + (slug(key) || "model")
}

// memberRef: magpie 的成员写法 provider/model，模型 id 里本身可能带斜杠。
export function memberRef(m) {
  return m.provider + "/" + m.model
}

// mergeKeys: 策略模型给的键 + 名称匹配到的键 → 真正并进一组的键。
// 三道护栏（实测 115 的模型会过度合并）：
// 1. 用户输入的模型本身永远保留（名称匹配到的键一定在结果里）；
// 2. 输入里带数字版本（v4.1、1017、5.3）时，键里的数字必须与它一致
//    —— 挡住 deepseekflash 被并进 deepseek-v4.1-flash；
// 3. 键里带输入没有的变体词（free / next / omni / pro …）就丢掉
//    —— 挡住 qwen3-8-flash-next、-free 被并进普通版。
const VARIANTS = ["free", "next", "omni", "pro", "lite", "weightless", "thinking", "preview", "plus", "turbo", "air"]

function variantsOf(s) {
  const n = normKey(s)
  return VARIANTS.filter((v) => n.indexOf(v) >= 0)
}

export function mergeKeys(query, llmKeys, named) {
  const q = String(query || "")
  const allowed = variantsOf(q)
  // 数字签名先去掉日期快照后缀再比：deepseek-v4-1-flash-1017 与 deepseek-v4-1-flash
  // 是同一模型的不同快照，数字都是 41；但 5.3 与 5.4 的 53 / 54 保留，仍算不同版本。
  const sig = (k) => baseKey(normKey(k)).replace(/[^0-9]/g, "")
  const names = Array.isArray(named) ? named : []
  // 变体词只在策略模型给的新键上把关：名称已经命中的键不丢，
  // 否则 "kimi" 这种名字里带 pro 的模型会被自己的过滤条件清空。
  const picked = (Array.isArray(llmKeys) ? llmKeys : []).filter((k) => variantsOf(k).every((v) => allowed.includes(v)))
  // 输入写了版本号就以它为准；只输 "glm" 这种没版本的，用策略模型选中的键的版本收紧。
  const want = sig(q) || (picked.length ? sig(picked[0]) : "")
  if (!want) {
    // 完全没有版本线索：名称命中的键版本还各不相同（flash → 10 个键），
    // 不猜，返回空让用户写清楚，而不是建出十个组。
    return new Set(names.map(sig)).size <= 1 ? [...new Set([...names, ...picked])] : []
  }
  return [...new Set([...names, ...picked].filter((k) => sig(k) === want))]
}

// applyMerge: 定时同步时出现的新键 → 更新组的键与「已判否」列表。
// 只保留策略模型判为同款、且过护栏的新键；其余记进 rejected，下次不再问。
export function applyMerge(query, llmKeys, w, candidates) {
  const known = w.keys || []
  const rejected = w.rejected || []
  const keys = mergeKeys(query, llmKeys, known)
  const added = keys.filter((k) => !known.includes(k))
  return {
    keys,
    rejected: [...new Set([...rejected, ...candidates.filter((k) => !keys.includes(k))])],
    added,
  }
}

// expandSnapshots: 把「同一模型的不同日期快照」并进同一批键。
// deepseek-v4-1-flash 与 deepseek-v4-1-flash-1017 归一到同一个 baseKey，
// 只要有一个键在结果里，同 baseKey 的键就都算进来。
export function expandSnapshots(keys, allKeys) {
  const bases = new Set((keys || []).map((k) => baseKey(normKey(k))))
  return [...new Set([...(keys || []), ...(allKeys || []).filter((k) => bases.has(baseKey(normKey(k))))])]
}

// preferBase: 组 id 用不带日期后缀的键，这样先输哪个名字都落在同一个组。
export function preferBase(keys) {
  const list = keys || []
  return list.find((k) => baseKey(normKey(k)) === normKey(k)) || list[0] || ""
}

// collapseWanted: 同一个模型的不同日期快照会被先后添加成两个维护项
// （先输 DeepSeek-V4.1-Flash，后来又输 DeepSeek V4.1 Flash 1017）。
// 按 baseKey 合并成一项；被合并掉的那些组 id 放进 removed，交给调用方删除。
export function collapseWanted(wanted) {
  const groups = new Map()
  for (const w of wanted || []) {
    const key = baseKey(normKey(preferBase(w.keys) || w.id || ""))
    const cur = groups.get(key)
    if (!cur) {
      groups.set(key, { ...w, keys: [...w.keys], rejected: [...(w.rejected || [])], ids: [w.id] })
      continue
    }
    cur.keys = [...new Set([...cur.keys, ...w.keys])]
    cur.rejected = [...new Set([...cur.rejected, ...(w.rejected || [])])].filter((k) => !cur.keys.includes(k))
    cur.ids.push(w.id)
    if (!cur.name && w.name) cur.name = w.name
    if (w.mergedAt && (!cur.mergedAt || w.mergedAt > cur.mergedAt)) cur.mergedAt = w.mergedAt
  }
  const kept = []
  const removed = []
  for (const { ids, ...w } of groups.values()) {
    const id = groupId(preferBase(w.keys) || w.id)
    for (const old of ids) if (old !== id) removed.push(old)
    kept.push({ ...w, id })
  }
  return { wanted: kept, removed }
}

// pickModel: 从策略模型的回复里取出它判定为同一模型的键。
// 回复可能是纯 JSON，也可能带前后文（有的模型把答案放在 reasoning 里），
// 所以按字段名找，再把不认识的键丢掉。
export function pickModel(text, allKeys) {
  const s = String(text || "")
  const known = new Set(allKeys)
  const km = /"keys"\s*:\s*\[([^\]]*)\]/.exec(s)
  const keys = km ? [...km[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).filter((k) => known.has(k)) : []
  const nm = /"name"\s*:\s*"([^"]*)"/.exec(s)
  return { name: nm ? nm[1].trim() : "", keys: [...new Set(keys)] }
}

const HOUR = 3600000

// quotaTier: 一个 seat 落在需求里的第几档，越小越先用。
//   0 免费额度快到期   1 免费额度   2 5 小时用量快到期
//   3 5 小时用量       4 永久额度   5 被限流/用尽（排最后）
// moejs 只给得到 seat 的 key/used/soon/pace/tokens/resting，拿不到「免费额度」
// 与「窗口类型」，所以按 soon（各窗口的重置点）近似分档：重置点在 6 小时内
// 一定是 5 小时窗；24 小时内是短周期的免费/日额度；更远的是长窗与永久额度。
export function quotaTier(seat, nowMs) {
  const now = nowMs || Date.now()
  if (!seat) return 5
  if (seat.resting) return 5
  if (typeof seat.used === "number" && seat.used >= 100) return 5
  const soon = Array.isArray(seat.soon) ? seat.soon.filter((t) => t > 0) : []
  const soonest = soon.length ? Math.min.apply(null, soon) : 0
  if (!soonest) return 4
  const left = soonest - now
  if (left <= 6 * HOUR) return 2
  if (left <= 24 * HOUR) return 0
  if (left <= 48 * HOUR) return 1
  return 3
}

// orderSeats: 策略入口。返回 seat 下标的排列。
// 档位相同则：剩余额度多的先用（tokens 是已用，越小越好），再按已用比例低的。
export function orderSeats(seats, options) {
  const list = Array.isArray(seats) ? seats : []
  if (list.length <= 1) return list.map((_, i) => i)
  const now = Number(options && options.now) || Date.now()
  const keyed = list.map((s, i) => ({
    i,
    tier: quotaTier(s, now),
    tokens: num(s.tokens),
    used: num(s.used),
  }))
  keyed.sort((a, b) => a.tier - b.tier || a.tokens - b.tokens || a.used - b.used || a.i - b.i)
  return keyed.map((x) => x.i)
}

function num(v) {
  return typeof v === "number" && isFinite(v) ? v : 0
}
