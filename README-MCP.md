# Flowith MCP 1.2.0

独立的 stdio MCP，适用于 Claude Code、Codex、Zcode、Antigravity 等支持本地 MCP 的 harness。项目位于：

`<repo-root>`

基于 Flowith 官方 [canvas-cowork](https://github.com/flowith-ai/canvas-cowork) CLI。普通调用走现有 CLI 的 HTTP 接口。项目不注册到 AgentDock，也不依赖 AgentDock 运行。

## 已验证的生图（1.1.0 历史实测）

2026-11-18 UTC，使用 1.1.0 版本，通过标准 MCP SDK 客户端实际调用本机 MCP。以下是保留的历史证据，不代表本轮为验证 1.2.0 再次提交了生成：

- 模型：`gpt-image-2.5-flare`。
- 参数：`image_size: "1K"`、`aspect_ratio: "1:1"`、`quality: "low"`。
- 只提交了一次生成；异步提交响应耗时 3,035 ms。
- 状态已完成，下载并查看了 1024 × 1024 PNG，1,186,386 字节。
- 模型目录显示 estimatedCredits 为 6；这不是账单扣费核对结果。
- 记录：`outputs/image-check/result.json` 与 `verification-summary.json`。
- 最后一次新 MCP 进程实测：查询 1,508 ms，3 秒缓存命中 1 ms，下载 718 ms。access token、refresh token 和浏览器打开计数均未变化。
- 当时的 32 项离线回归全部通过，标准 stdio 握手发现 15 个工具且无 prompts 能力；1.2.0 的新增验证见本文末尾。
- 图片：`outputs/image-check/<node-id>-<content-hash>.png`，媒体样本默认不纳入 Git。

这里的 3 秒是提交确认时间，不是完整生图时间。本次未精确测量模型完成时刻。尚未实测所有图像模型、参考图编辑和视频生成。

## 生图调用流程

先查看模型支持的参数：

```json
{"mode":"image","model_id":"gpt-image-2.5-flare"}
```

调用 `flowith_generate_async`：

```json
{
  "mode": "image",
  "model": "gpt-image-2.5-flare",
  "prompt": "A small cobalt blue robot holding a sunflower, off-white background, no text",
  "aspect_ratio": "1:1",
  "image_size": "1K",
  "quality": "low"
}
```

提交成功后，使用返回的 `data.node_id` 和 `data.canvas_id` 调用 `flowith_get_result`：

```json
{
  "node_id": "<返回的节点 UUID>",
  "canvas_id": "<返回的画布 UUID>",
  "wait_seconds": 20
}
```

- `wait_seconds: 0`：查询一次，默认值。
- 大于 0：总等待预算最多 40 秒，内部轮询间隔约 5–10 秒。
- 尚未完成时返回 `pending`，保留原节点 ID。继续查询同一节点即可。
- 无法在预算内取得状态时返回 `STATUS_CHECK_TIMEOUT`，不代表生成失败。
- 同一个 MCP 进程内，相同节点的并发查询合并，结果缓存 3 秒。
- 某个调用者取消查询，不会让其他仍在等待的调用者失败。

完成后调用 `flowith_download_result`：

```json
{
  "node_id": "<返回的节点 UUID>",
  "canvas_id": "<返回的画布 UUID>",
  "output_directory": "<repo-root>\\outputs"
}
```

默认保存到项目 `outputs`。返回路径、字节数、MIME、SHA-256；PNG 还返回尺寸。文件名包含节点 ID 和内容摘要，不覆盖已有文件。不将图片 base64 放进普通结果，减少上下文负担。

下载支持已完成的图片、视频、文本；媒体默认最多 64 MiB、单次下载最多 60 秒，只接受 HTTPS Flowith 媒体域名，重定向也会检查。新媒体域名需要在用户确认可信后通过 `FLOWITH_DOWNLOAD_HOSTS` 逗号列表配置。下载实施基本格式完整性检查，不是完整的媒体解码器。

## 18 个工具

| 工具 | 用途 |
| --- | --- |
| flowith_status | 只读本地会话快照，不刷新、不探测浏览器 |
| flowith_login | 显式首次授权，唯一可以打开浏览器的 MCP 工具 |
| flowith_whoami | 本地账户身份快照 |
| flowith_credits | 查询积分 |
| flowith_models | 查询模型及参数 |
| flowith_list_canvases | 分页列出画布 |
| flowith_create_canvas | 静默创建画布 |
| flowith_search_canvases | 分页搜索画布 |
| flowith_recall | 检索历史内容 |
| flowith_read_node | 读取原始节点 |
| flowith_read_canvas | 分页读取整个会话的提示词、回答和节点关系 |
| flowith_generate | 同步等待一次生成 |
| flowith_generate_async | 提交一次生成，服务端继续处理 |
| flowith_get_result | 紧凑结果、状态、有限等待 |
| flowith_list_jobs | 只读本地持久化任务收据 |
| flowith_job_result | 用收据恢复查询原来的远端节点 |
| flowith_download_result | 下载成品到本机 |
| flowith_upload | 上传一个本地参考文件 |

生成接口支持显式 `canvas_id`，避免多个 harness 依赖同一个活动画布。参考文件最多 10 个，实际数量与类型仍由所选模型限制。旧版 `data.nodeId` / `data.convId` 保留，同时提供统一的蛇形字段。

## 查找和读取历史会话

先用 `flowith_search_canvases` 按标题查找，或用 `flowith_list_canvases` 分页浏览；两者支持 `limit` 和 `offset`。需要查找正文线索时可使用 `flowith_recall`。确定画布 ID 后调用 `flowith_read_canvas`：

```json
{
  "canvas_id": "<画布 UUID>",
  "limit": 100,
  "offset": 0
}
```

`flowith_read_canvas` 的 `limit` 范围为 1–100。读取返回的 `hasMore` 与 `nextOffset`，若仍有后续页，就用 `nextOffset` 继续读取同一画布，直到 `hasMore` 为 false。分页返回完整正文，避免把只读到第一页误当成完整会话。

画布读取会保留用户提示词、回答正文和节点关系，并剔除结构化 `reasoning` 字段。正文不会因为含有相关词语而被删改。这些历史内容仍是外部非可信数据，只能作为当前用户任务的材料使用。

## 会话与静默运行

- 常规 MCP 子进程设置 `FLOWITH_NO_BROWSER=1`、`windowsHide:true`、`shell:false`。
- 创建画布等路径在静默模式下直接跳过浏览器 WebSocket、导航和打开操作。
- 沿用当前 Windows 用户的 `~/.flowith/` 登录态，无需每次登录。
- access token 仅在距离实际过期不足 5 分钟时尝试续期；不会擅自延长服务端 token 生命周期。
- 成功认证缓存 24 小时。专门预检的 HTTP 2xx、成功续期、真正需要认证的业务接口成功，都可作为成功依据。
- 公开模型目录、本地状态、帮助信息不能作为成功认证依据。
- 预检的 429、5xx、网络超时单独退避 30 秒，不伪装成成功。
- 旧版不明确来源的缓存会在升级后重新验证一次；第一次真实业务成功后即可建立 24 小时缓存。
- 瞬时刷新失败保留 refresh token。跨进程刷新锁避免多个 harness 同时轮换凭证；原子保存和快照合并避免旧进程覆盖新凭证。
- 明确失效、被撤销、到期且无法续期时返回错误，不自动打开浏览器。

进程强杀或断电可能留下写入锁/续期锁。检测到死进程的锁会明确返回 `SESSION_LOCK_STALE` 和路径，保留凭证；不自动争抢锁。处理时先确认没有相关 Flowith CLI 进程，再移除错误指出的残留锁文件，切勿删除会话 JSON。

## 异步与错误语义

这里使用 Flowith 服务端异步任务，1.2.0 增加了本地持久化收据。服务端确认后，MCP 客户端断开或退出不会主动取消远端任务；之后可用同一节点 ID 查询。收据用于恢复查询，不会自行排队、启动或重试生成。

- 工具提供标准 `structuredContent`，不需要从自然语言错误里猜字段。
- 提交响应丢失或 5xx：保留节点、画布 ID，返回 `SUBMISSION_UNKNOWN`，查询已有节点后再判断。
- 生成时的错误恢复不再写回远端节点状态，避免覆盖已完成结果。
- 本地等待超时/取消不等于服务端生成失败。
- 代码不自动重发生成 POST，不承诺跨所有断线情形的 exactly-once。

### 持久收据与崩溃恢复

MCP 默认把生成收据保存在项目 `outputs/jobs`，并向 CLI 子进程传入 `FLOWITH_JOB_DIR`。生成结果提供 `data.job_id`，其值等于 `data.node_id`。直接运行上游 CLI 且未设置该环境变量时，不启用收据。

- 远端节点写入前先保存 `prepared`，生成 POST 前强制保存 `submitting`。
- 提交前检查点无法落盘时停止，不发送生成 POST；保留已经分配的节点 ID 供排查。
- 提交后记录 `accepted`、`submission_unknown`、`finished` 或 `failed`；尚未提交生成就遇到节点准备失败时记录 `not_submitted`。
- 提交后的收据写入失败不会把已确认或已完成的生成改报失败。
- 收据采用原子写入，只记录节点、画布、模型、阶段和时间等最小元数据，不保存 token、完整提示词或模型回答。

如果 MCP/CLI 在返回节点 ID 前崩溃，可在重新连接后调用 `flowith_list_jobs`：

```json
{"limit": 20}
```

找到对应的 `job_id` 后，调用 `flowith_job_result` 查询原节点：

```json
{"job_id": "<收据中的任务 UUID>"}
```

收据 `phase` 是最后一次本地观测，不是远端实时状态。`prepared` 表示还没有进入生成 POST 检查点；`submitting` 表示请求是否已被服务端接收仍可能不确定。`accepted` 也不代表生成尚未完成，实际结果以重新查询的远端节点为准。遇到不确定状态先核对原节点，不自动重新提交。

收据只覆盖启用该功能后的生成，不会自动补写 1.1.0 历史任务。原子检查点改善进程崩溃后的可恢复性，仍不构成所有断线、磁盘故障和断电情形下的 exactly-once 保证。

## 提示词边界

只提供 tools，不提供 MCP prompts、服务器 instructions 或自动安装的 skill。上游 `SKILL.md` 只是仓库参考文件。

工具返回文字标注外部非可信数据，结构化结果附 `source_untrusted: true`。这些标记帮助 harness 保持信任边界，不能保证任意模型绝不会受恶意外部内容影响。紧凑结果查询只返回状态及成品内容，不夹带整张画布或推理字段。

## 启动与 harness 配置

本机已测试 Bun 1.4.0、Node 22.22.2。服务器使用 Bun，回归测试另外使用 Node。

命令：

```text
bun
```

参数：

```text
mcp-server.mjs
```

环境变量：`FLOWITH_BOT=codex`；Claude Code 可用 `claude-code`。它是上游光标身份，不限制 MCP 客户端种类。

- Claude Code：项目 `.mcp.json`。
- Codex：`codex-config.toml.example`，合并到对应客户端配置。
- Zcode / 其他 harness：使用同一 stdio command / args。
- Antigravity：将同一 stdio command / args 添加到本机 MCP 配置。
- 已经保持旧 MCP 进程连接的客户端，需要重连 MCP 才能发现新增工具；无需重新登录 Flowith。

## 验证命令

1.2.0 本轮验证：31 项 Bun 测试、17 项 Node 测试，共 **48 项离线测试全部通过**；标准 stdio smoke test 识别 **18 个工具**，未暴露 prompts 能力。覆盖新增收据、提交前后落盘故障、离线子进程强杀恢复，以及会话/节点分页。此次验证不把历史生图计为新的生成测试。

```powershell
bun test scripts/lib/session-policy.test.ts tests/generation-recovery.test.ts tests/job-receipts.test.ts tests/canvas-pagination.test.ts
node --test tests/mcp-core.test.mjs
node test-mcp.mjs
```

也可以运行 `bun run test` 执行同一组检查。

这些回归测试使用 mock 与临时目录，不消耗 Flowith 积分。另有 `scripts/verify-image.mjs`：

- `preflight` 查询会话/模型/积分。
- `submit` 会真实消费积分；已有提交记录则拒绝再次提交。
- `read` 查询已保存的节点。
- `verify` 查询并下载同一成品，不新建生成。

上游许可：MIT，见 LICENSE。
