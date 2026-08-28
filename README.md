# dsl-workbench — design-canvas 可视化协作前端

> design-canvas 的配套前端：把「任意代码 → 积木 → 可信组合」这条流水线渲染成可交互的工作台。协议/数据层在后端 [design-canvas](https://github.com/xr192172/design-canvas)（MCP server），本前端是产品层。

## 这是什么

- 后端产出结构化 DSL JSON（人 / LLM ↔ 契约 ↔ 代码 的双向绑定协议层）
- 本前端通过 HTTP 拉取实时 DSL，渲染成**可交互图**：沙盘视图、版本对比、问题清单、探针回放、运行时契约、代码审批
- 后端不可达时自动回退本地快照，页面总能打开

## 功能

| 模块 | 说明 |
|---|---|
| **沙盘视图** | 网格/流向/径向三种布局；全局/详细视图；缩放/小地图；**免连线·数据名匹配**渲染（同名单节点不画线也互通，悬空/重名自动标红） |
| **版本历史** | 每次保存一个快照；对比两版契约 diff；按住滑块预览历史视图 |
| **问题清单** | 注册表校验（悬空/重名/无产出者）+ 运行时契约疑似 bug + 残留探针 + 节点注记，一键跳转 |
| **探针管理** | 运行时探针台账、真实事件回放（trace-exec）、LLM 自动插桩、残留探针收尾 |
| **运行时契约** | 埋点观测自动回写契约（活文档账本），行为基线金丝雀比对 |
| **代码审批** | 后端写盘前 M2 审批流：approve/reject 真实落盘变更 |
| **来源接线编辑器** | 语义层来源覆盖：节点参数指定来自哪个上游 |
| **数据名注册表** | 产出/来源两侧联动校验 |

## 快速开始

```bash
npm install
npm run dev        # 开发：默认连 http://127.0.0.1:8123 后端
npm run build      # 构建产物到 dist/
npm run typecheck  # 类型检查
```

后端起法：在 design-canvas 仓库 `npm run serve`（默认 8123 端口）。后端没起也能跑——前端自动回退本地快照数据。

## 架构

```
后端 design-canvas (MCP server + HTTP API)
        │  /api/features · /api/feature-dsl · /api/trace-exec · /api/code/*
        ▼
dsl-workbench
  src/data/api.ts    ← live 胶水层：拉后端实时 DSL，失败回退本地快照；代码审批 M2 + trace-exec
  src/adapter/       ← 归一化：RawDsl → IR（节点/边/面板/注册表）
  src/views.ts       ← 左侧子视图渲染（沙盘/版本/问题/源码/同步/探针/契约）
  src/registry.ts    ← 数据名注册表校验（悬空/重名/无产出者）
  src/contract.ts    ← 运行时契约台账 + 版本间契约 diff
  src/probe.ts       ← 运行探针（埋点观测 → 回写契约）
  src/main.ts        ← 状态 + 事件编排
```

## 许可

双许可（源码可用）：
- **个人 / 非商业**：免费使用
- **企业商业使用**：需购买商业许可（详见 LICENSE）

协议层（design-canvas）保持 MIT，本前端独立采用本许可。
