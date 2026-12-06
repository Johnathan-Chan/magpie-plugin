// magpie 的「无限火力」路由策略。
//
// moejs 运行时里只有 console，没有 fetch/process，所以这里只做纯排序：
// 每个 seat 只带 key / account / used / soon / pace / tokens / resting 这几个字段。
// 档位：免费额度快到期 > 免费额度 > 5 小时用量快到期 > 5 小时用量 > 永久额度，
// 被限流（resting）或用尽的排最后。
//
// 策略 key 只能是 ASCII（magpie 限制 ^[A-Za-z0-9][A-Za-z0-9._-]*$），
// 「无限火力」只是 UI 文案，key 用 unlimited。
import { orderSeats } from "./lib.js"

export const strategies = {
  unlimited: (pool, seats, options) => orderSeats(seats, options),
}
