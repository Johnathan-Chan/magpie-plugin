// 自检：node --test（不依赖 magpie，也不需要网络）。
import test from "node:test"
import assert from "node:assert/strict"
import { aliasKeys, applyMerge, sameVersion, groupByModel, groupId, matchModel, modelKey, normKey, orderSeats, pickModel, quotaTier, splitAliases, staleMembers } from "./lib.js"

const providers = [
  { id: "workbuddy", name: "WorkBuddy", models: [{ id: "deepseek-v4.1-flash", merge: "deepseek-v4-1-flash", context: 1000000 }] },
  { id: "loomy", name: "Loomy", models: [{ id: "DeepSeek-V4.1-Flash", merge: "deepseek-v4-1-flash", context: 768000 }] },
  { id: "meoo", name: "Meoo", models: [{ id: "deepseek-v4.1-flash-1017", merge: "deepseek-v4-1-flash-1017", context: 768000 }] },
  // 无 merge，只能靠 id 归一化
  { id: "qwenwork", name: "QwenWork", models: [{ id: "deepseek-flash", context: 768000 }] },
  { id: "lobsterai", name: "Lobster", models: [{ id: "deepseek-flash", context: 768000 }] },
  // 关闭的供应商、关闭的模型都不该进来
  { id: "offprov", name: "Off", off: true, models: [{ id: "deepseek-flash" }] },
  { id: "loomy2", name: "Loomy2", models: [{ id: "DeepSeek-V4.1-Flash", on: false }] },
]

test("normKey 抹平大小写、斜杠和标点", () => {
  assert.equal(normKey("deepseek-ai/DeepSeek-V4.1-Flash"), "deepseekv41flash")
  assert.equal(normKey("DeepSeek-V4.1-Flash"), normKey("deepseek-v4.1-flash"))
})

test("modelKey 优先用 merge", () => {
  assert.equal(modelKey({ id: "x", merge: "deepseek-v4-1-flash" }), "deepseek-v4-1-flash")
  assert.equal(modelKey({ id: "DeepSeek-V4.1-Flash" }), "deepseekv41flash")
})

test("groupByModel 按 merge 收成员，跳过关闭的", () => {
  const g = groupByModel(providers, "deepseek-v4-1-flash")
  assert.deepEqual(g.members.map((m) => m.provider), ["workbuddy", "loomy"]) // 上下文大的先
  assert.equal(g.members[0].context, 1000000)
})

test("groupByModel 无 merge 时靠归一化 id 分组，且成员不足两个返回 null", () => {
  const g = groupByModel(providers, normKey("deepseek-flash"))
  assert.deepEqual(g.members.map((m) => m.provider).sort(), ["lobsterai", "qwenwork"])
  assert.equal(groupByModel(providers, "deepseek-v4-1-flash-1017"), null) // meoo 只有一个
})

test("黑名单排除供应商", () => {
  const g = groupByModel(providers, "deepseek-v4-1-flash", { blacklist: { loomy: true } })
  assert.equal(g, null) // 只剩 workbuddy
})

test("matchModel 先精确后子串", () => {
  assert.deepEqual(matchModel(providers, "deepseek-v4-1-flash"), ["deepseek-v4-1-flash"])
  assert.deepEqual(matchModel(providers, "DeepSeek-V4.1-Flash"), ["deepseek-v4-1-flash"])
  assert.ok(matchModel(providers, "glm").length === 0)
})

test("groupByModel 接受多个键，把不同叫法的供应商并进一组", () => {
  const p2 = providers.concat([{ id: "dumate", name: "Dumate", models: [{ id: "deepseek-v41-flash" }] }])
  const g = groupByModel(p2, ["deepseek-v4-1-flash", normKey("deepseek-v41-flash")])
  assert.deepEqual(g.members.map((m) => m.provider).sort(), ["dumate", "loomy", "workbuddy"])
  assert.equal(g.key, "deepseek-v4-1-flash")
  assert.deepEqual(g.keys.sort(), ["deepseek-v4-1-flash", "deepseekv41flash"])
})

test("groupId 只用小写字母数字点和横线", () => {
  assert.equal(groupId("DeepSeek V4.1 Flash"), "magpie-auto-group-deepseek-v4.1-flash")
  assert.match(groupId("a/b"), /^magpie-auto-group-[a-z0-9.-]+$/)
})

test("quotaTier 分档", () => {
  const now = 1_000_000_000_000
  const h = 3600_000
  assert.equal(quotaTier({ soon: [now + 2 * h] }, now), 2) // 5 小时窗快到期
  assert.equal(quotaTier({ soon: [now + 12 * h] }, now), 0) // 免费额度快到期
  assert.equal(quotaTier({ soon: [now + 36 * h] }, now), 1) // 免费额度
  assert.equal(quotaTier({ soon: [now + 200 * h] }, now), 3) // 5 小时用量（更远）
  assert.equal(quotaTier({ soon: [] }, now), 4) // 永久额度
  assert.equal(quotaTier({ soon: [], resting: true }, now), 5)
  assert.equal(quotaTier({ soon: [], used: 100 }, now), 5)
})

test("orderSeats 返回下标的排列，档位小的在前", () => {
  const now = 1_000_000_000_000
  const seats = [
    { key: "permanent", soon: [] },
    { key: "window", soon: [now + 2 * 3600_000] },
    { key: "free-expiring", soon: [now + 12 * 3600_000] },
    { key: "resting", soon: [], resting: true },
  ]
  const out = orderSeats(seats, { now })
  assert.deepEqual([...out].sort(), [0, 1, 2, 3]) // 是排列
  assert.deepEqual(out, [2, 1, 0, 3])
})

test("splitAliases 用 | 分开多个叫法", () => {
  assert.deepEqual(splitAliases("DeepSeek-V4.1-Flash | DeepSeek V4.1 Flash 1017"), ["DeepSeek-V4.1-Flash", "DeepSeek V4.1 Flash 1017"])
  assert.deepEqual(splitAliases("  glm-5-3-flash | "), ["glm-5-3-flash"])
  assert.deepEqual(splitAliases(""), [])
})

test("aliasKeys 取各叫法命中键的并集，组里能收全不同叫法的供应商", () => {
  const p2 = providers.concat([{ id: "dumate", name: "Dumate", models: [{ id: "deepseek-v41-flash" }] }])
  const keys = aliasKeys(p2, ["deepseek-v4-1-flash", "deepseek-v41-flash"])
  assert.deepEqual(keys.sort(), ["deepseek-v4-1-flash", "deepseekv41flash"])
  const g = groupByModel(p2, keys)
  assert.deepEqual(g.members.map((m) => m.provider).sort(), ["dumate", "loomy", "workbuddy"])
  // 归一化相等也算命中：merge 键与无 merge 的 id 归一化后相同，两个都带上
  assert.deepEqual(aliasKeys(p2, ["deepseek-v4-1-flash", "no-such-model"]).sort(), ["deepseek-v4-1-flash", "deepseekv41flash"])
})

test("aliasKeys 的 merge 键与归一化键不会重复", () => {
  const keys = aliasKeys(providers, ["deepseek-v4-1-flash", "DeepSeek V4.1 Flash"])
  assert.deepEqual(keys, ["deepseek-v4-1-flash"])
})

test("pickModel 从带前后文的回复里取出已知键", () => {
  const out = pickModel('思考中… {"name":"DeepSeek V4.1 Flash","keys":["deepseek-v4-1-flash","nope"]} 完毕', ["deepseek-v4-1-flash"])
  assert.deepEqual(out, { name: "DeepSeek V4.1 Flash", keys: ["deepseek-v4-1-flash"] })
})

test("applyMerge 保留别名命中的键，新键判否进 rejected", () => {
  const m = applyMerge(["deepseekv41flash"], ["deepseek-v4-1-flash"], ["deepseekv41flash", "deepseekflash"])
  assert.deepEqual(m.keys, ["deepseek-v4-1-flash", "deepseekv41flash"])
  assert.deepEqual(m.added, ["deepseekv41flash"])
  assert.deepEqual(m.rejected, ["deepseekflash"])
})

test("sameVersion 只挡「用户没写版本号却混了多个版本」", () => {
  assert.equal(sameVersion(["glm"], ["glm-5-4", "glm-5-3-flash"]), false)
  assert.equal(sameVersion(["GLM 5.3 flash"], ["glm-5-4", "glm-5-3-flash"]), true)
  assert.equal(sameVersion(["Deepseek v4.1 flash"], ["deepseek-v4-1-flash", "deepseek-v4-1-flash-1017"]), true)
})

test("staleMembers 去掉供应商不再提供的成员，保留关着/没就绪的供应商", () => {
  const p = [
    { id: "workbuddy", ready: true, models: [{ id: "deepseek-v4.1-flash", on: true }] },
    { id: "loomy", ready: true, models: [{ id: "deepseek-v4.1-flash-1214", on: true }] }, // 厂商已下架旧模型
    { id: "raccoon", ready: true, models: [{ id: "sn-deepseek-v4-1-flash-1017", on: false }, { id: "sn-deepseek-v4-1-flash-1214", on: true }] },
    { id: "offprov", ready: true, off: true, models: [] },
    { id: "empty", ready: true, models: [] }, // 模型列表空，判断不了
    { id: "broken", ready: true, listError: "401", models: [] },
  ]
  const members = [
    "workbuddy/deepseek-v4.1-flash:high",
    "loomy/DeepSeek-V4.1-Flash",
    "loomy/deepseek-v4.1-flash-1214",
    "raccoon/sn-deepseek-v4-1-flash-1017",
    "raccoon/sn-deepseek-v4-1-flash-1214",
    "offprov/anything",
    "empty/anything",
    "broken/anything",
    "gone/anything",
  ]
  assert.deepEqual(staleMembers(members, p), [
    "loomy/DeepSeek-V4.1-Flash",
    "raccoon/sn-deepseek-v4-1-flash-1017",
    "gone/anything",
  ])
})
