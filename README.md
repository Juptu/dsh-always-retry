# dsh-always-retry — DSH 无限重试

装上就完事：DSH 执行任务时，模型请求遇到限流（429）、5xx、超时、断连、空响应，以及中转站的泛型 `upstream_error: Upstream request failed`，不再重试 5 次（甚至一次都不重试）就放弃，而是**一直重试到成功**，像 Pi 一样。不用再去手改 `~/.dsh/profiles/desktop/cordis.patch.yml` 里每个供应商的 `retryPolicy`。

## 安装

从 GitHub 安装：在 DSH 里进 **设置 → 插件 → 添加插件**，填仓库地址：

```text
https://github.com/Juptu/dsh-always-retry
```

或者在 DSH 聊天窗口里让 Agent 用插件管理器安装：

```text
请使用 plugin_manager 安装这个插件：
action: install_bundle
target: https://github.com/Juptu/dsh-always-retry
安装后确认 dsh-always-retry 已启用。
```

也可以克隆/下载本仓库后从本地目录安装（`plugin_manager → install_bundle`，target 填本地文件夹的绝对路径）。

npm 包 `@juppt/dsh-always-retry` 尚未发布（待发布），发布前请用上面的 GitHub 或本地目录方式安装。

装完启用即可，默认就是无限重试，无需任何配置；更新文件后重启 DSH 生效。改配置在 设置 → 插件 里改，或改本包 `cordis.patch.yml` 的 `config`。

## 原理

DSH 内置的 `@deepseek-ai/dsh-llm-retry` 在 `agent/request-error` 瀑布上执行供应商自带的 `retryPolicy`（默认 normal 模式、白名单 5 种错误、最多重试 5 次）。本插件在同一瀑布上注册一个 **prepend 监听**，在内置执行器读策略之前改写 `payload.retryPolicy`：保留原策略的全部字段，只把模式设为 normal、预算换成超大值、白名单并入本插件的错误码，然后 `next()` 放行。

> 0.1.2 修复：0.1.0/0.1.1 把策略整对象替换成配置形状（退避参数嵌套在 `backoff` 里），但执行器读的是解析后的扁平形状（`initialDelayMs`/`maxDelayMs`/`jitterRatio` 在顶层），读不到退避字段算出 NaN 延迟，重试一触发就报 `session event "llm/retry" carries non-JSON-serializable data`。0.1.2 改为保留原策略字段、只覆盖预算与白名单，退避字段缺失或非有限数时才用插件配置补齐。

这样选的原因：

- **只有一个计数器**：重试计数、持久化 `llm/retry` 事件、界面上的重试次数显示、`Retry-After` 处理全都还是内置的，不会和内置策略双重计数打架。
- **不用 `mode: 'always'`**：always 模式会重试*所有*失败，包括鉴权失败、参数错误这种重试一万次也不会好的。改写成 normal + 1,000,000 次预算，只重试白名单里的瞬时错误，效果等同无限，但不会在死错误上空转。
- **不挡下游恢复**：`CONTEXT_OVERFLOW` 不在默认白名单里，上下文压缩等下游恢复监听照常接管；与 turn-compaction 插件可同时启用，互不干扰。

## 配置

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后完全不改写供应商策略 |
| `maxRetries` | `0` | 重试上限；`0` = 无限（实际预算 1,000,000 次） |
| `retryableCodes` | `EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT, PI_AI_ERROR, UNKNOWN, STREAM_CLOSED` | 哪些错误码才重试；想让额度耗尽也等下去就加上 `QUOTA` |
| `initialDelayMs` | `1000` | 退避首次等待（毫秒）；仅当供应商策略缺失/无效时用此值补齐，供应商已有的退避参数保留不变 |
| `maxDelayMs` | `60000` | 单次等待上限，同上仅作补齐；注意供应商 `Retry-After` 超过其策略的 `maxDelayMs` 时内置执行器会放弃重试 |
| `jitterRatio` | `0.2` | 退避抖动比例（0–1），同上仅作补齐 |

## 注意事项

- **额度真用完了会一直重试**：如果上游是额度耗尽且被归类为 `RATE_LIMIT`/`SERVER`，插件会按退避一直等下去，直到额度恢复或你手动点停止。长时间任务挂着不管前想清楚。
- 每次重试都是一次新的模型请求，成功的那次正常计费；失败的请求是否计费取决于上游/中转站。
- 鉴权失败（`AUTH`）、参数错误（`INVALID_REQUEST`）等不在白名单里，照常立即报错，不会掩盖配置问题。
- **为什么默认白名单含 `PI_AI_ERROR`/`UNKNOWN`/`STREAM_CLOSED`**：中转站返回的泛型 `upstream_error: Upstream request failed`（含 HTTP 200 的 SSE 错误）在 DSH 里被归类为兜底码 `PI_AI_ERROR`，不在内置的 5 类可重试错误里，不加它这类失败一次都不重试、直接报「本轮运行失败」。`UNKNOWN`/`STREAM_CLOSED` 覆盖其他适配器上同类的未分类/流中断失败。代价：个别不可恢复错误若被误归为 `UNKNOWN` 也会一直重试，需手动点停止；有明确错误码的鉴权/参数错误仍不重试。
- 本插件对所有供应商生效，包括你手改过 `retryPolicy` 的供应商（会被覆盖）。只想对某个供应商无限重试、其余保持默认的话，不要用本插件，直接给那个供应商写 `retryPolicy: { mode: always }`。

## 开发

核心逻辑在 `policy.mjs`（纯函数，无 DSH 依赖），`host.mjs` 只做 schema 声明与监听注册。跑测试：

```sh
node --test
```

兼容 DSH `>=0.2.2-rc.5 <0.4.0-0`。MIT。
