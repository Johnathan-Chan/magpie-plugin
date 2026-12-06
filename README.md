# magpie-auto-group

magpie 的插件应用：一个「无限火力」路由策略 + 按模型名自动维护路由组 + billion-context（bili）模型表同步，自带配置页。

在 magpie 的插件页里粘 `github:Johnathan-Chan/magpie-plugin` 即可安装（也可以 `magpie plugin add <本地路径>`）。

## 安装

```
magpie plugin add github:Johnathan-Chan/magpie-plugin
```

装好后插件页出现「自动路由组 / Auto Group」。页面里的「打开 magpie」跳到 3430 的路由组页。

## 它做什么

**1. 路由策略 `magpie-auto-group/unlimited`（无限火力）**

在路由组里把 routing 选成它，组内成员按这个顺序试：

1. 免费额度快到期
2. 免费额度
3. 5 小时用量快到期
4. 5 小时用量
5. 永久额度
6. 被限流 / 已用尽（排最后）

策略跑在 magpie 的 moejs 里，只有 `console`，拿到的 seat 也只有 `key / account / used / soon / pace / tokens / resting`。所以档位是按 `soon`（每个额度窗口的重置时间）近似：≤6 小时当作 5 小时窗，≤24 小时当作免费额度快到期，≤48 小时当作免费额度，更远当作 5 小时用量，没有 `soon` 当作永久额度。这是 magpie 0.1.4798 的能力边界，不是本插件的取舍。

**2. 按模型名自动建组**

配置页输入模型名（如 `deepseek-v4.1-flash`），插件会：

- 在所有**已启用**的供应商里找提供该模型的成员，建成路由组 `magpie-auto-group/<模型名>`；
- 组 id 是 `magpie-auto-group-<slug>`（magpie 的组 id 只允许小写字母数字点和横线）；
- 默认 `routing = magpie-auto-group/unlimited`、`affinity = session`、`firstToken = 60`、`context = 0`（取最大成员）、`sink = true`、`unlists = true`；
- 之后新增的供应商自动追加进同一个组（已有成员和用户改过的字段都不动）；
- 删除组即从维护列表移除，之后不再自动重建。

成员匹配优先用 magpie 的 `merge`（同款模型的合并键），没有 `merge` 时退回模型 id 归一化（去掉 vendor 前缀、标点、大小写）。

纯名称匹配会把同一模型拆成两组（`dumate` 没有 `merge`，id 是 `deepseek-v41-flash`；`MiniMax` 有 `minimax-m4` 与 `minimaxm4`）。配置页可以填一个**策略模型**，支持两种协议，自动识别：

- **d3 决策模型**（如 `http://192.168.1.115:4101`，走 `POST /v1/systemone`）：把每个候选键变成一个「是不是同一个底层模型」的判断题，一次读入全部问题，约 7 秒；`noul ≥ 0.8` 才算同一个（官方阈值 0.5 太松，实测只输 `glm` 时 `glm-5.4` / `glm-5.2` 会得到 0.59–0.66）。
- **OpenAI 兼容的 `/v1`**（如 `http://192.168.1.115:4102/v1`）：让模型直接回一行 `{"name":…,"keys":[…]}`，模型名与密钥可选。

两种都失败（没配、超时、答不出来）就退回名称匹配。地址写 `http://host:4101` 或 `http://host:4102/v1` 都行，缺 `/v1` 会自动补。

添加模型时问一次，之后**每次定时同步也会问**：网关里出现组还没见过的新键（新供应商，或某供应商给同一模型起了新叫法），只把这些新键发过去判定，判为同款的自动并进组。判为「不是」的键记进该组的 `rejected`，下次同步不再重复问，所以稳态下不会每轮都调用策略模型。

结果有护栏：用户输入的模型本身一定保留；输入带版本号时（`v4.1`、`1017`、`5.3`）键的数字必须一致；`free` / `next` / `omni` 这类变体词必须出现在输入里。只输 `flash` 这种没有版本线索又命中多个版本的名字，不猜，直接提示写清楚 —— 避免一次建出十个组。

**3. 供应商黑名单**

被排除的供应商不会被自动加进任何组，但供应商本身不关闭。

**4. bili 同步**

把 magpie 的 `/v1/models` 合并进 bili 某个上游的 `models` 表（只增改，不删已有项），然后 `POST /__bili/config/reload`。地址、上游键、间隔都可配，间隔最小 30 秒。

## 实现上的三个约束

这些是 magpie 0.1.4798 的实测行为，决定了代码的形状：

- **插件页 CSP 是 `connect-src 'none'`**：页面自己发不出任何请求。所以 `page/index.html` 只是带路页，真正 UI 由插件自带的 service 吐出来，数据直接内联进 HTML。
- **沙盒 frame 只有 `allow-scripts`**（没有 `allow-forms`）：表单提交会被拦。所以所有动作都是导航到 service 的 GET 路径，service 改完状态 303 跳回首页。页面里没有一处 `fetch`。
- **写插件 options 会重启 Bun host**（`SetOptions`/`SetPageOptions` 无条件 `Restart()`），而 service 就跑在 host 里。所以插件状态只写自己的 `state.json`（`$XDG_STATE_HOME/magpie-auto-group/`），绝不写 magpie 的 options。

service 通过容器 env 里的 `MAGPIE_WEB_KEY` 调 3430 的 web API，通过回环地址调 3425 的 gateway，都只在容器内网卡上。

## 开发

```
node --test          # lib.js 的纯函数测试，不需要 magpie
node index.mjs       # 直接起服务（排障用）
```

`lib.js` 同时被 middleware（moejs，只能相对导入）和 service 使用，所以里面不能碰 `fetch` / `process` / `fs`。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.mjs` | magpie 的入口，`server(input, options)` 起 service |
| `server.mjs` | service：组维护、黑名单、bili 同步、配置页 HTML |
| `lib.js` | 模型匹配/分组/额度分档，middleware 与 service 共用 |
| `unlimited.middleware.js` | 导出 `strategies.unlimited` |
| `page/index.html` | 带路页，跳到 service 的 UI |
| `lib.test.js` | `node --test` |
