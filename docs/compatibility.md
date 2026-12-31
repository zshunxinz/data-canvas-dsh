# DSH 兼容性

最后更新：2026-12-31

插件版本基线：`data-canvas-dsh` v0.34.0

当前运行与 npm latest 的 DSH：`0.4.0-rc.2`

这份文档回答两个不同的问题：

- **`engines.dsh`** 表示宿主安装器允许参与的 DSH 版本范围；当前声明为 `^0.3.0-rc.4 || ^0.4.0-rc.2`。
- **“已验证”** 表示该插件版本在对应 DSH 版本上实际加载并跑过本文列出的检查。安装范围不代表每个未来的 RC 都已经验证。

## 已验证矩阵

| DSH | 插件 | 状态 | 验证日期 | 说明 |
| --- | --- | --- | --- | --- |
| `0.4.0-rc.2` | `0.34.0` | 已验证 | 2026-12-31 | 471 项 Node 测试通过（含快速排版/我的模板、图表与表格样式、图表尺寸重排）；DSH 契约与 0.33.0 基线一致；客户端改动已在本机 DSH 窗口查看，尚未重启核对新版本清单 |
| `0.4.0-rc.2` | `0.33.0` | 已验证 | 2026-12-30 | 450 项 Node 测试通过（含轻量画布、查询重新计算、更新卡片与页面查询记录）；DSH 契约与 0.32.0 基线一致，尚未重启进行实机复验 |
| `0.4.0-rc.2` | `0.32.0` | 已验证 | 2026-12-30 | 插件管理器接受 `engines.dsh` 并激活 `xcharts-canvas`；Host 工具注册可见、Client 侧栏两项 active；445 项 Node 测试通过；适用升级指南复核通过 |
| `0.3.0-rc.4` | `0.31.0` | 已验证 | 2026-12-21 | 本文改动在本机 DSH 中重新组合，插件行 active；全量 Node 测试与元数据/兼容测试通过 |
| `0.3.0-rc.4` | `0.30.0` | 已验证 | 2026-12-21 | Host/Client 激活、17 个工具、画布/数据源面板与 Slot 可见；匿名接口返回 401；424 项 Node 测试通过 |

> Git 安装或升级后需要重启 DSH；仅客户端源码变化时可刷新浏览器页面。浏览器交互与主题/多语言渲染尚未做自动化 E2E，仍应在 DSH Web/Desktop 中检查。

## DSH 升级检查清单

当 DSH 发布新的 RC 或稳定版时：

1. **检查上游版本**

   ```bash
   node scripts/check-dsh-upstream.mjs
   ```

   脚本读取 npm 上的 `@deepseek-ai/dsh` 最新版本并与 `docs/compatibility.json` 的已验证列表比较。新版本会以非零退出码提示“需要验证”，网络失败也会明确报错，不会把失败当作通过。

2. **运行插件测试**

   ```bash
   pnpm test
   ```

   当前测试覆盖 Host 路由、存储、数据源、工具 schema、信任边界、客户端渲染与 DSH 兼容契约。

3. **在隔离 profile 中实际安装与加载**

   优先使用临时 DSH home/profile，避免影响正在使用的数据。安装本插件并启动该 profile，检查：

   - 插件管理器接受版本声明，没有 `incompatible-version`；
   - Host 工具注册成功，schema 与 `tools/result` 监听正常；
   - 侧边栏出现「数据源」「分析画布」，主面板、对话工具卡片等 Slot 可渲染；
   - `/api/xcharts-canvas/capabilities` 在认证后返回 200，未认证请求被拒绝；
   - 最小闭环：导入小 CSV → 执行查询 → 添加到画布 → 打开画布；
   - 浏览器控制台没有块加载、主题或 React 错误。

4. **更新兼容矩阵**

   通过后，更新 `docs/compatibility.json` 与本文件的已验证矩阵，并记录对应插件版本、日期和验证范围。需要修复时先补回归测试，再发布补丁版本。

5. **记录破坏性变化**

   若新版本暂时无法兼容，在矩阵中写明影响与可用回退版本，而不是用版本豁免掩盖问题。

## 当前重点检查的 DSH 契约

- Host 工具注册、`tools/result`、`systemPrompt.section`；
- `webServer.register()` 的认证要求、`connection.admit()` 的 owner peer；
- Client `slots.inject()` / `slots.register()` 的 key/id 与生命周期；
- `__ModuleLoader__` 包入口和 `client.echarts.js` chunk 注册；
- `locale` 的 `LocaleSnapshot.active` 与主题 token；
- `@数据源` 输入触发器的注册、释放和重载。

## 支持承诺

- 优先验证最新 DSH 版本；目标是新版本发布后 7 天内给出明确兼容结论（这是工程目标，不是法律 SLA）。
- 破坏性变化优先用补丁版本或临时回退指引解决；无法修复时诚实写明，不以“能安装”冒充已验证。
- 用户遇到兼容问题时，请提供：DSH 精确版本、插件版本、错误文本（尽量含错误码）、系统与 Node 版本。
- 反馈入口：[GitHub Issues](https://github.com/zshunxinz/data-canvas-dsh/issues)。

## 本次验证的已知限制

- 自动化覆盖 Host/Client 源码逻辑和 DSH 契约断言；目前没有独立的真实浏览器 E2E 流水线。
- DSH 0.4 仍是 RC；`engines.dsh` 的范围会在新 RC/稳定版到来时按实际测试结果更新。
