# magpie-pirten-continuation

针对 Magpie 自定义供应商 `pirten`（Responses API）的百轮续跑插件（网关无损折叠中间件 + 本地回环会话轮换中继 + 状态监控页）。

> **上游致谢与协议说明**
> 本仓库基于 [XiNian-dada/magpie-pirten-continuation](https://github.com/XiNian-dada/magpie-pirten-continuation)（MIT License，原设计改编自 `dsh-passthrough-compact@0.3.0`）二次改进，保留原作者完整版权与 [MIT License](LICENSE)。

## 为什么需要这个改进版

Pirten 存在 **单会话 100 轮 / 100 次调用上限**（触发后返回 HTTP 400：`当前会话已达 100 轮上限，请新开会话继续` 或 `本会话累计调用已达 100 次上限`）。在 Codex 真实长程编程任务中，单纯依赖上游版本容易因为 Codex 专属消息格式与中途屏障触发跳过折叠（`skip=...`），最终仍在第 100 轮报错。

本版本针对 **Pirten + Codex 长会话** 做了以下核心增强（已在真实多小时连续编程会话中实测跑通单会话 900+ 轮、零百轮 400）：

1. **完整兼容 Codex `agent_message`**：支持含 `encrypted_content` 块的 `agent_message` 校验与归档，不再因未知块跳过折叠。
2. **异步多段输出工具调用安全（1 对 N `call_id`）**：兼容 Codex 后台 `exec`（`yield_time_ms`）为同一 `call_id` 产生多个延迟 `custom_tool_call_output` 的场景，使用全局区间扫描彻底消除误报 `orphan_output`，并保证绝不把调用与延迟输出切分到检查点两侧。
3. **跨越瞬态中途 `developer` 通知**：默认平滑跨越 Codex 动态插入的 `<command_sessions>`、`<image_resize_notice>`、`<model_catalog_change>`、`<turn_aborted>` 瞬态状态通知（`crossNoticeDeveloperBarriers`），不再意外重置轮数计数。
4. **策略类中途屏障保留式分段折叠（根治 `barrier_reset`）**：对于中途插入的 `<tools>`、`<model_switch>`、`<permissions instructions>`、`additional_tools` 以及其他任意未知 `system`/`developer` 策略消息，**原样保留其独立 `developer` 角色与原始顺序（绝不降级吞入 `user` 检查点）**，同时把屏障之前已完成的轮次无损折为前置检查点（`foldPreBarrierSegments`），避免前后合计超过 100 轮触发报错。
5. **固定步长锚点保缓存（`fixedStrideAnchor`）**：按固定步长确定性切割检查点，在相邻两次折叠之间保持折叠前缀字节级完全一致，大幅提高上游 Prompt Cache 命中率。
6. **归档剥离失效 `encrypted_content`（`stripArchivedEncryptedContent`）**：已折入 JSON 检查点的旧 `reasoning` / `agent_message` 密文无法被上游复用，自动剥离以显著减小请求体积；近期活跃尾部推理密文完整保留。
7. **`/compact` 自动放行**：检测到 `/v1/responses/compact` 路径时直接跳过折叠，不干扰上下文压缩请求。
8. **4 层限流错误精准识别**：[lib/errors.mjs](lib/errors.mjs) 兼容“100 轮上限”“100 次上限”及多种中英文 / `error.code` 变体，准确区分 `turn_limit`（内容轮数上限）与 `call_limit`（会话累计次数上限），并避免无意义重放与误判。
9. **开箱即用的实测默认参数 & Windows 兼容测试**：[package.json](package.json) 内置实测稳定的默认选项（`triggerTurns: 80`、`fixedStrideAnchor: true` 等），并修复原测试套件在 Windows 上的路径与文件权限断言。

## 工作原理

- **网关折叠中间件**（[pirten-continuation.middleware.js](pirten-continuation.middleware.js)）：运行于 Magpie 内置 ES2019 中间件引擎（同步、零依赖、无 I/O），仅作用于 `provider.id === "pirten"` 且 `protocol === "responses"`。当模型输出段达到 `triggerTurns`（默认 `80`）时，将早期历史无损打包为单条 `user` JSON 检查点，保留近期 `maxRetainedTurns`（默认 `14`）轮完整对话与工具配对，使发往 Pirten 的可见模型轮数始终保持在 100 轮以内。
- **本地回环中继**（[service.mjs](service.mjs) + [lib/relay.mjs](lib/relay.mjs)）：由 Magpie 插件宿主自动托管，仅监听 `127.0.0.1:18886`，在累计调用到达 `rotateEvery`（默认 `90`）前自动轮换发往 Pirten 的会话标识（`session_id` / `x-session-id` / `prompt_cache_key`），避免触发按会话标识累计的调用上限。会话映射仅保存原会话标识的 SHA-256 哈希与随机 UUID 别名，不存储对话正文或密钥。
- **状态监控页**（[page/](page/)）：在 Magpie 侧边栏提供 `Pirten 接续` 脱敏监控面板，展示请求数、轮换次数、在途请求与近期状态码。

## 安装与配置步骤

> 本插件不会自动改写你的 Magpie 供应商配置，安装后请按下面步骤手动配置 `pirten`。

### 1. 克隆仓库并验证测试（需 Node.js >= 22）

```bash
git clone https://github.com/Suzuranwwww/magpie-pirten-continuation.git
cd magpie-pirten-continuation
npm run check
npm test
```

### 2. 安装到 Magpie

**方式 A：从本地克隆目录安装（推荐，不受自动更新覆盖）**

**Windows（PowerShell）**：

```powershell
magpie.com plugin add <本地仓库绝对路径>
```

**macOS / Linux**：

```bash
magpie plugin add <本地仓库绝对路径>
```

**方式 B：直接通过 GitHub 安装**

```powershell
# Windows 用 magpie.com，macOS/Linux 用 magpie
magpie.com plugin add github:Suzuranwwww/magpie-pirten-continuation
```

安装完成后，Magpie 会自动使用 [package.json](package.json) 中的默认推荐参数。如需手动确认或微调选项：

```powershell
# Windows 用 magpie.com，macOS/Linux 用 magpie
magpie.com plugin options magpie-pirten-continuation '{
  "enabled": true,
  "triggerTurns": 80,
  "maxRetainedTurns": 14,
  "rotateEvery": 90,
  "port": 18886,
  "upstreamBase": "https://free.pirten.com/v1",
  "rotatePromptCacheKey": false,
  "stripContinuationFields": true,
  "fixedStrideAnchor": true,
  "crossNoticeDeveloperBarriers": true,
  "foldPreBarrierSegments": true,
  "stripArchivedEncryptedContent": true
}'
```

### 3. 将 `pirten` 的 Responses 地址指向本地中继

```powershell
# Windows 用 magpie.com，macOS/Linux 用 magpie
magpie.com provider set pirten responses=http://127.0.0.1:18886/v1
```

验证中继已就绪：

```powershell
curl http://127.0.0.1:18886/health
```

返回 `"ready": true` 即表示正常运行。

如需随时回滚直连 Pirten：

```powershell
magpie.com provider set pirten responses=https://free.pirten.com/v1
```

### 4. Pirten 长会话强烈建议的配套设置（上下文压缩）

Pirten 上游**不支持原生上下文压缩（`/compact`）**，长会话在避开 100 轮限制后，若上下文增长超过 Pirten 窗口仍会报错。建议在 Magpie 中同步配置：

1. 将 Codex 下 `pirten` 模型的上下文触发压缩窗口调至约 `200k`（避免撑爆上游窗口）。
2. 为 Codex 指定一个**其他支持上下文压缩的模型**作为压缩专用模型（`codexCompactModel`），这样主会话到达 200k 时会自动走外部压缩模型完成 `/compact`，压缩后的精简上下文继续留在 Pirten 跑。

## 中间件选项参考

| 选项 | 默认值（Magpie 插件） | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用折叠中间件 |
| `triggerTurns` | `80` | 触发无损折叠的模型轮数阈值（范围 `2..99`，建议留足余量低于 100） |
| `maxRetainedTurns` | `14` | 折叠后保留的近期完整模型轮数（范围 `1..triggerTurns-1`） |
| `rotateEvery` | `90` | 本地中继每多少次请求轮换一次上游会话别名（范围 `1..99`） |
| `port` | `18886` | 本地回环中继端口（仅绑定 `127.0.0.1`） |
| `upstreamBase` | `https://free.pirten.com/v1` | Pirten 上游 Responses 基地址 |
| `stripContinuationFields` | `true` | 未达折叠阈值时也移除 `previous_response_id` / `conversation`（配合中继必开） |
| `rotatePromptCacheKey` | `false` | 配合 `pirten-relay` 使用时**务必保持 `false`**，由中继统一管理别名 |
| `fixedStrideAnchor` | `true` | 固定步长锚点折叠，保持同一步长窗口内检查点字节级稳定以保护缓存 |
| `crossNoticeDeveloperBarriers` | `true` | 平滑跨越 `<command_sessions>` / `<image_resize_notice>` / `<model_catalog_change>` / `<turn_aborted>` 等瞬态通知 |
| `foldPreBarrierSegments` | `true` | 遇到中途策略类 `developer`/`system`/`additional_tools` 屏障时原样保留屏障，并折叠其之前的已完成轮次 |
| `stripArchivedEncryptedContent` | `true` | 仅在归档检查点内剥离已失效的 `encrypted_content`，活跃尾部完整保留 |

## 注意事项与已知边界（仅 Pirten 相关）

1. **必须保持 `rotatePromptCacheKey: false` 且 `stripContinuationFields: true`**：中继依赖客户端重发完整 `input` 并由中继统一改写会话标识；若请求携带 `previous_response_id` / `conversation`，中继会拒绝（HTTP 409）以防静默丢上下文。
2. **修改或重载本插件前，建议先确认 `active` 为 0**：查询 `http://127.0.0.1:18886/health` 确认没有在途请求再关闭/重启插件，避免掐断正在生成的回复。
3. **Magpie 自动更新其他社区插件可能短暂重启 `magpie-bun`**：本地中继与 Magpie 其他 Bun 社区插件共用托管进程；若后台自动更新了其他未使用的社区插件，会触发 `magpie-bun` 重启并导致当时正在 `18886` 上传输的那一条请求出现一次 `wsarecv: An existing connection was forcibly closed`（502，随后秒恢复，重试即可）。如果希望跑长任务时完全免打扰，可在 Magpie 中关闭不常用社区插件的自动更新。
4. **Pirten 子代理内部触发压缩限制**：主会话的 `/compact` 可由 Magpie 转发到其他压缩模型，但单个 Pirten 子代理如果自身上下文跑满触发内部压缩，目前 Magpie 仍会发往 Pirten 并收到“本站不支持上下文压缩”（通常主代理会自动接管重试，不会卡死全局）。
5. **Pirten 上游自身超时与风控**：若单轮任务过重、深度推理耗时超过 Pirten 站点网关约 300 秒限制，上游 Cloudflare 仍会返回 `502 Bad Gateway`（拆小单轮步骤即可避开）；账号无订阅（403）或上游站点本身宕机/风控规则变化超出本插件能力范围。
6. **本地插件目录不会被自动覆盖**：通过本地路径安装的插件默认关闭自动更新；如需调整或回退分段折叠行为，可随时将 `foldPreBarrierSegments` 设为 `false`，无需修改代码。

## 许可证

本项目延续上游仓库的 [MIT License](LICENSE)，保留原版权声明 `Copyright (c) 2026 XiNian-dada`。
