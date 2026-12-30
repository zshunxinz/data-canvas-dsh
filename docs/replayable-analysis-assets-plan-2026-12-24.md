# 可重放分析资产实施方案

日期：2026-12-24  
目标版本：data-canvas-dsh v0.31.0 之后

## 定位

插件不引入新的计算引擎。Agent 继续用 DSH 提供的工具计算；插件负责把计算过程变成
**可核对、可重放、可版本化的分析资产**：

- 记录：完整代码/命令、输入、输出指纹、环境声明；
- 关联：卡片数据版本 ↔ Recipe ↔ 运行记录；
- 编排：查询类 Recipe 由插件现有数据访问能力在 worker 中重跑；Agent Recipe 委托
  DSH/Agent 在原权限下执行；
- 验证：重放后比较输出指纹，不覆盖旧结果，不自动写画布；
- 兼容：新数据全部放 sidecar，不改旧画布、旧结果、旧备份和旧工具参数。

主线是 **Agent 计算配方（Recipe）**；SQL/结构化查询是插件内可自动执行的确定性特例。
例程（Routine）是 Recipe 成熟后的上层组合，不是第一步。

## 核心对象

### Recipe（不可变）

一个 Recipe 是一个封闭的计算单元，存于 `recipes/<id>.json`，不塞进卡片字段。

```json
{
  "format": "data-canvas-recipe",
  "version": 1,
  "id": "rcp_<32 hex>",
  "title": "execute_python 计算配方",
  "created_at": "2026-12-24T00:00:00.000Z",
  "executor": {
    "kind": "agent-tool",
    "tool": "execute_python",
    "arguments": { "code": "完整代码，不截断" },
    "sha256": "arguments 的稳定 JSON 哈希"
  },
  "inputs": [],
  "environment": {
    "scope": "same-dsh-install",
    "observed": { "node": "v24.x", "platform": "win32", "arch": "x64", "timezone": "Asia/Shanghai" },
    "cwd": null
  },
  "outputs": [
    { "kind": "stdout", "sha256": "输出指纹", "bytes": 123, "preview": "脱敏预览（最多 2000 字符）" }
  ],
  "determinism": { "network": "unknown", "clock": "unknown", "random_seed": null },
  "origin": { "session_id": "...", "call_id": "...", "tool": "execute_python" },
  "completeness": "missing_inputs",
  "missing": ["inputs", "environment"]
}
```

规则：

- 代码/命令完整保存；显示可截断，存储不能截断。
- 输入、环境拿不到时如实标 `missing_inputs` / `missing_environment`，不伪造完整。
- 多工具调用不自动拼配方；需要显式登记或 UI 组成，否则只记轨迹。
- `arguments` 中可能含敏感内容，Recipe 只在本地 owner 可读，不进入模型工具摘要和日志。
- 环境第一阶段只承诺“同一 DSH 安装/本机可复现”，不承诺跨机。

### ReplayRun（后续阶段）

只放引用、指纹和状态，不复制大表：`queued / running / succeeded / failed / interrupted`，
`kind: reproduce | rerun`。Reproduce 要求同输入；换数据版本/参数是 rerun。

### 与卡片的关联（后续阶段）

- 继续读取既有 `calculation_ref` 和 `executions/`；
- 新增 `recipe-links/` sidecar，按 `data_version_id` 记录卡片版本与 Recipe 的关系；
- 不依赖旧版插件保留新的卡片字段；不改变 `chart_spec` 的渲染兜底语义。

## 实施阶段

### P0 兼容基线

- 冻结旧画布、旧备份、旧结果、旧 `calculation_ref`/`executions` 样本；
- 新增 Recipe 校验/存储纯函数和回归测试；
- 验收：旧格式可读，旧哈希算法不变，未引入行为变更。

### P1 Recipe 捕获 MVP（本轮实施）

- 监听现有 `tools/result`；对 `execute_python` / `bash` / `pwsh` 生成不可变 Recipe；
- 完整保存工具 arguments，输出保存 stdout 哈希/字节数/脱敏预览；
- 新目录 `recipes/`，独立原子写入；捕获异步排队，失败只记日志，不影响工具结果；
- `canvas_trace` 读取卡片 `calculation_ref` 对应 Recipe 的**摘要**（不含代码原文）；
- 验收：真实调用可生成完整 Recipe；没有输入/环境时如实标记；未匹配工具不生成文件；
  捕获失败不影响任何工具调用；旧证据继续可读。

### P2 输入、输出与关联（P2a 已实施）

- `result` / `datasource` / `file` / `parameter` 输入解析与哈希；
- 可选登记工具补齐输入/输出（Agent 工具）；UI 登记后续；
- `recipe-links/results/` 按结果 ID 关联查询 Recipe；结果卡片的冻结 `binding`/`calculation_ref` 派生关联，不写旧卡片；
- Trace 展示 input/output/environment/completeness，不展示完整代码正文给模型。

### P3 单 Recipe 重放闭环（后端已实施，UI 待接）

- `POST /recipes/:id/replays`、运行状态、重放收尾工具；
- 查询 Recipe 在 worker 中执行；Agent Recipe 委托 DSH/Agent 原样执行；
- 插件自己计算输出指纹，不采信模型自报哈希；
- 成功/不同/不可比/失败/中断均落记录，旧结果和旧卡片不动。

### P4 参数化重跑、数据版本与对照

- Recipe 命名参数、数据源版本家族、目标版本选择；
- 同输入复现与换输入重跑分开；对照包含覆盖率和环境/版本变化说明；
- 完整结果才做合计对照；部分结果明确标注不可比。

### P5 例程与应用提案

- 多 Recipe 命名例程、运行历史、上次成功基线；
- 生成只含“可更新卡片 / 未覆盖卡片”的提案；用户确认后按 revision 原子应用；
- 插件没有报告发布模型，因此“不自动发布”对应“不自动写画布”。

### P6 性能与交付加固

- 捕获、哈希、大文件读取移出主线程；列表走旁路索引，避免全量 JSON 解析；
- 工作区备份可选携带 Recipe/例程元数据（不含密钥和大表），旧版可忽略；
- 补齐旧格式、捕获失败、重放失败、中断和重启恢复测试。

## 非阻塞与兼容硬规则

1. 现有 17 个工具的参数、必填项和返回形状不变。
2. `canvas_add_card` 没有 Recipe 仍照常成功，只显示“仅声明/不可复现”。
3. 捕获失败只降级证据；重放只由用户显式触发；不自动重放、不自动改卡。
4. 插件永不 `eval`、永不直接 spawn 保存的代码；重放走 DSH 正常权限与审批。
5. 不改画布 `schema_version`、备份 `format_version`、结果哈希算法；不在启动时迁移旧数据。
6. 未知 Recipe 版本只降级为只读证据，不造成工具/画布报错。

## 本轮实施状态

- [x] 方案落盘
- [x] P0：Recipe schema/store 与兼容回归测试
- [x] P1：捕获管线、Trace 摘要、package 测试登记
- [x] P2a：查询配方捕获与结果关联、可选登记工具、Trace 输入/输出/环境摘要
- [x] P3：查询 Recipe 在 worker 重放、Agent Recipe 经 sessionController.prompt 委托、输出指纹校验、重放接口
- [x] 运行受影响测试与全量测试

实施记录：

- 新增 `lib/recipes.js`（Recipe V1 校验、稳定哈希、模型/UI 安全摘要）、
  `lib/recipe-store.js`（不可变原子 sidecar，`recipes/<id>.json`）和
  `lib/recipe-capture.js`（`tools/result` 异步捕获、完整 arguments、stdout 指纹与脱敏预览）。
- `index.js` 的 `tools/result` 监听在保留旧 `executions/` 记录的同时排队 Recipe 捕获；
  捕获异步、不抛出到工具结果，写入失败只记 `recipe capture unavailable` 警告。
- `TraceService.read` 在既有 `calculation_ref` 证据之外返回 `recipe` 摘要；摘要不含
  代码、arguments 或输出原文，旧证据回退路径不变。
- P1/P2a 的自动捕获覆盖 `execute_python` / `bash` / `pwsh` 与 `datasource_query`；
  Agent 工具没有输入清单/环境时如实标记 `missing_inputs`，不宣称可重放。
- P2a 新增 `analysis_recipe_register`（可选）：`result`、`datasource` 输入由本地存储校验并
  补哈希，`file` 输入需显式 `path + sha256`，`parameter` 为名称/值；`environment`
  为声明对象。登记写入 `recipe-manifests/`，不改 base Recipe、代码、结果或卡片；
  可增量补全，完整性状态从 `missing_inputs` 更新为 `complete`。
- 查询结果通过 `recipe-links/results/<resultId>.json` 索引到 Recipe；卡片的冻结
  `binding`/`calculation_ref` 在 `TraceService.read` 中派生 Recipe 摘要，老卡片/老结果
  无链接时仍按旧证据读取。浏览器 UI 登记与文案、重放、数据源版本家族、Routine、
  性能阶段留待后续。
- P3 新增 `lib/recipe-replay.js`、`lib/recipe-replay-worker.js` 与重放 sidecar
  `recipe-replay-runs/`：只有 `complete` 的 Recipe 可重放；查询 Recipe 用
  worker_threads 走现有 `DataStore.query`（结果仍按原格式落盘），Agent Recipe 通过
  DSH `sessionController.prompt` 把原样工具参数交回会话；`tools/result` 观察器按
  session + 工具 + 参数哈希匹配并比较 stdout 指纹。输出不同只标 `different`，不覆盖旧结果；
  运行超时标 `REPLAY_TIMEOUT`；同一 Recipe 并发重放返回 `REPLAY_CONFLICT`。
- 新增能力接口：`GET /recipes`、`GET /recipes/:id`、`GET/POST /recipes/:id/replays`、
  `GET /recipe-replays/:id`，沿用既有 owner 认证。浏览器 UI 操作入口尚未实现。
- 同时修复 `lib/data-parser.js`：解析 worker 必须带专属标记，否则其他导入 DataStore 的
  worker（本次的查询重放 worker）会把自身 workerData 误当上传文件解析。

验证：

- `node --test tests/recipe-capture.test.js tests/recipe-register.test.js tests/recipe-replay.test.js`：11/11 通过。
- 全量：`node scripts/build-client.mjs` + 全部 445 项 node 测试通过（含新增 11 项）。
- 查询 Recipe 的真实 worker 重放已测试；Agent Recipe 的 `sessionController.prompt`
  仅用测试替身验证，尚未在真实 DSH 会话中注入重放提示；浏览器 UI 未实现。
