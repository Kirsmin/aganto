# AGENTS.md

本文件面向在本仓库工作的 AI Agent / 协作者。

## 分支规则（最重要）

- **`dev` 是默认分支，也是唯一允许提交的分支。** 所有开发、修复、重构、依赖更新都在 `dev` 上进行。
- **`main` 仅作为占位分支存在，必须保持为空。** 不要向 `main` 提交、合并、rebase、force-push，也不要删除或重命名它。
- 不要直接推送未在 `dev` 上验证过的改动；不要用 `main` 做特性分支的基线（它没有内容）。
- 需要历史干净时，在 `dev` 上 rebase / squash；禁止改写 `main`。

## 项目概览

Aganto 是一个本地 Agent 框架：单二进制 `aganto`，Web 端交付。
TypeScript 编排 + SQLite 事件日志 + Vue 3 前端，使用 Bun 运行时与 workspace（`packages/*`）。

目录结构：

- `packages/core`：事件日志折叠、渲染、upcast、lint 等纯逻辑。
- `packages/schema`：配置、事件、工具、线协议的类型定义。
- `packages/store`：SQLite 存储（事件日志、blob、project/session）。
- `packages/tools`：工具实现（bash / read / write / edit / glob / grep / git / delete / move / subagent / agent_output / agent_control / todo 等）。
- `packages/host`：HTTP + WebSocket 服务、认证、gate、LLM provider、插件、UI 内嵌资产。
- `packages/ui`：Vue 3 前端（Vite 构建，产物由 `scripts/embed-ui.ts` 内嵌进 host）。
- `scripts`：构建与 UI E2E 脚本；`examples`：示例插件。

## 常用命令

```bash
bun install
bun run dev         # 启动 host（默认 127.0.0.1:7887）；UI 开发另跑 cd packages/ui && bunx vite
bun run test        # 逻辑层全量测试
bun run typecheck   # tsc --noEmit
bun run build       # 构建 UI → 内嵌资产 → bun --compile 生成单二进制 ./aganto
```

数据目录默认 `~/.aganto`（可用 `--data-dir` 或 `AGANTO_DATA_DIR` 覆盖）。

## 约定

- 不提交构建产物与本地文件：`aganto`、`node_modules/`、`packages/ui/dist/`、`_ref/`、`docs/`、`README.md` 均已在 `.gitignore` 中，请勿强制加入版本控制。
- 不引入任何参考实现或第三方源码快照（`_ref/` 仅本地参考）。
- 改动须带必要的行为测试（逻辑层位于各 package 的 `*.test.ts`），提交前跑 `bun run test` 与 `bun run typecheck`。
- **不要做不必要的测试**：只测真实行为/协议/请求体/事件/磁盘效果；**禁止为界面文案、状态标签、提示语、错误文案写测试断言**（文案可改，测试不应因文案变化而失败）。不为简单改动堆砌测试。
- 提交信息使用中文或英文均可，保持简短、说明「做了什么」；一次提交只做一件事。
