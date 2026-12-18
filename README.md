# magpie-auto-group

magpie 的插件应用：一个「无限火力」路由策略 + 按模型名自动维护路由组 + billion-context（bili）模型表同步，自带配置页。

在 magpie 的插件页里粘 `github:Johnathan-Chan/magpie-plugin` 即可安装（也可以 `magpie plugin add <本地路径>`）。

## 安装

```
magpie plugin add github:Johnathan-Chan/magpie-plugin
```

装好后插件页出现「自动路由组 / Auto Group」。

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
- 同步时会把供应商已经不再提供的成员从组里拿掉：供应商还在但模型 id 已不在它的模型列表里，或模型在但已被关掉（`on: false`，magpie 解析不到它）。供应商整个关着/没就绪、或模型列表为空时不删，避免误删；
- 删除组即从维护列表移除，之后不再自动重建。
- 每个组可点「更新」原地改模型名（`|` 多叫法）：只按新名单重算该组成员，**组 id、名称、路由规则都不动**，已经配好这个组的客户端无需改配置；此后的新供应商仍按原来的只追加规则进入。

成员匹配优先用 magpie 的 `merge`（同款模型的合并键），没有 `merge` 时退回模型 id 归一化（去掉 vendor 前缀、标点、大小写）。

### 同款模型不同叫法：用 `|` 写多个别名

不同供应商经常给同一个模型起不同名字（`dumate` 没有 `merge`，id 是 `deepseek-v41-flash`；`MiniMax` 有 `minimax-m4` 与 `minimaxm4`；`modelscope` 带 `-1017` 日期快照）。插件**不做任何猜测**，把几种叫法用 `|` 隔开一起写上：

```
deepseek-v4.1-flash | deepseek-v41-flash | deepseek-v4.1-flash-1017
MiniMax M4 | minimax-m4
```

每个叫法各自匹配（原样相等 → 归一化相等 → 子串），取并集建组；之后新增的供应商只要叫法命中其中任何一个，就自动进组。组 id 取第一个叫法命中的键，所以把最规范的写法放最前面，id 才稳定。

子串匹配只在一个键上命中时才生效：只写 `glm` 会同时命中 `glm-5.4` / `glm-5.3` / `glm-5.2`，这时不建组，页面会列出相近的键，让你补上版本号或用 `|` 写清楚 —— 避免把不同版本混进一个组。

### 可选：让策略模型来判断同款

名字匹配总有猜不准的时候（`deepseek-flash` 到底是不是 `deepseek-v4.1-flash`？）。配一个**策略模型**，就把「你写的每个叫法」和网关里全部模型键一起交给它，由它决定哪些键是同一个底层模型：

- d3 决策模型（如 `http://your-host:4101`）：每个候选键问一个是/否，`noul ≥ 0.8` 算同款；
- OpenAI 兼容接口（如 `http://your-host:4102/v1`）：一次提问，读回复里的 `{"keys":[...]}`。

地址可以省 `/v1`。多个叫法用 `|` 分隔，策略模型按这**多个叫法**一起判断。策略模型判为同款的键与名称匹配命中的键取并集，所以名称匹配不会因为策略模型漏判而丢成员。没配或调用失败时退回纯名称匹配。

定时同步时，网关里出现的新键也只问策略模型（已判否的键记在 `rejected` 里，不重复问；没有新键时零调用）。

**3. 按组排除供应商**

每个自动组里都有「排除供应商」下拉：这个模型在不同供应商里要排查掉的不一样，所以排除是**按组**配的。被排除的供应商会从该组的成员里拿掉，也不会被自动加回去，但供应商本身不关闭；点「恢复」即可重新加回来。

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
| `server.mjs` | service：组维护、按组排除、bili 同步、配置页 HTML |
| `lib.js` | 模型匹配/分组/额度分档，middleware 与 service 共用 |
| `unlimited.middleware.js` | 导出 `strategies.unlimited` |
| `page/index.html` | 带路页，跳到 service 的 UI |
| `lib.test.js` | `node --test` |
