# 统一模型 (dsh-local-model-switch-all)

一个 dsh-go 原生插件：在 App 面板里选一个模型，让对话统一使用它。

## 用法

1. 打开任意对话，点输入框上方的「统一模型」胶囊（输入框上方只有这一个按钮，不再有额外状态文字），或在对话详情「插件」页打开面板。
2. 面板分页逐层展开：
   - **选择渠道**：同一个渠道的「默认 / modlens vision / region-limited」等版本合并成一个渠道项；只有一个模型的渠道点一下即选中。
   - **选择模型**：列出该渠道的模型（只有一个模型且带 vision 线路的会展开）；有 vision 线路的模型下方多一行「↳ vision 线路（可看图）」。
   - **思考等级**：选中的模型若支持思考等级，会进入这个页面：可选「默认」或具体等级（如 Off / Low / High / Max）；选完回到模型页。
   - 每页顶部有「← 返回」。
3. 选择渠道页下方有两个开关（默认都关）：
   - **已归档对话也切换**：归档的对话会在重新打开时切换到这个模型。
   - **所有对话都切换**：所有对话（无论是否在运行）都切换到这个模型；正在运行的立即切换，未打开的会在打开时切换。
4. 点「应用」。

## 作用范围

- 应用后，所选模型（含所选的思考等级 reasoningEffort）会被设为部署的默认模型：之后新建的对话都使用它。
- 「已归档对话也切换」：为归档对话登记待切换，等它被重新打开（恢复 Agent）时切换；不会改写历史记录，也不会强开已归档对话。
- 「所有对话都切换」：列出全部对话（sessionController.list() 的 items + agents.list() 兜底），正在运行的立即 agent.model.select() 切换，未运行的登记 pending 等打开（agent/created）时切换。
- 「清除」：取消强制设置；已经切换过的对话保持当时模型，不回滚。

## 独立运行与容错

插件只在 `ctx.inject(['dshGo'], ...)` 里工作，对其他引擎服务（llm / agentDefaultModel / agents / workspaceRegistry / storage）全部用 `ctx.get(...)` 取并判空：
缺少任何一个只会让对应能力显示「不可用」，不会抛错、不会导致引擎崩溃。

## 安装 / 卸载

从 npm 安装：

```sh
dsh plugin --profile web add dsh-local-model-switch-all
dsh plugin --profile web remove dsh-local-model-switch-all
```

本地开发时也可以直接指目录：`dsh plugin --profile web add <插件目录>`。
改 `lib/index.js` 后需重载插件（`plugin_manager` 关再开，或 App 引擎页重启引擎）。

## 许可

MIT