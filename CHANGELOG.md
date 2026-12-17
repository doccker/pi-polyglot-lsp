# Changelog

## Unreleased

## 0.1.6

- 新增 Swift 支持（`sourcekit-lsp`，`.swift`；`Package.swift` 作为工作区根标记）。服务器首次使用前先做 `workspace/synchronize`（`index: true`，旧名不可用时回退 `sourcekit/workspace/synchronize`，上限 15 秒）；诊断一律走拉取；同步超时/不可用、拉取失败时返回「未就绪」说明，不再输出「无诊断」，引用结果附注索引可能未完成；自动诊断在就绪前只预热不追加
- Swift：无构建配置的 Xcode 工程（只有 `.xcodeproj` / `.xcworkspace`）不报诊断（sourcekit-lsp 会给出假错误），返回补救指引（`xcode-build-server` 生成 `buildServer.json` 或改用 SwiftPM）；hover / 定义 / 引用 / 符号照常
- Swift：就绪同步超时后下一次查询会重新同步（两个方法名都不可用则不重试）；拉取响应无效（`null` 或缺 `items` 数组）按请求失败处理，不当作无诊断；强制拉取不走客户端缓存；`.bsp` 必须是目录才算构建配置；`Package.swift` 只对 Swift 参与工作区根查找
- 修复：服务器在请求途中退出时，`didClose` 清理不再抛 `LSP server not connected` 覆盖请求结果，活跃请求计数总会归还

## 0.1.5

- 修复：系统提示注入由返回 `systemPrompt`（forced prompt）改为写入 `systemPromptOptions.sections.lsp`。forced prompt 会把所有 system 消息折叠成一条头部，AGENTS.md 或工具一变头部文本即变，击穿 Anthropic 前缀缓存并使会话内 preserved thinking 块全部失效；改走 section 后 pi 可按增量追加
- 适配把工具名改写为 `mcp__pi__*` 的 provider（如 `@zgltyq/pi-provider-claude`）：通过 `registerToolRenderer` 为别名提供紧凑渲染，对话区不再退回默认样式；pi 不支持该 API 时静默跳过

## 0.1.3

- 编辑后自动诊断：`edit` / `write` 修改受支持文件后，若该语言服务器已运行，自动追加一行 `LSP diagnostics (auto): …`（至多 5 条 error，warning 只计数），不额外占用模型轮次；服务器未运行时仅后台预热，不等待
- 新增配置 `autoDiagnostics`（默认 `true`）
- 修复：`didClose` 后迟到的 `publishDiagnostics` 被写入缓存，导致重新打开文件时返回上一版过期诊断（影响显式 `lsp_diagnostics` 与自动诊断）

## 0.1.2

- 底栏常驻空闲标识 `○ LSP`：插件加载即显示，调用时切换为 starting / 执行中，完成提示停留 5 秒后回到空闲

## 0.1.1

- 工具调用紧凑渲染：调用行 `LSP references path:line:col`，结果默认一行摘要（引用数、诊断数/错误数、hover 签名、失败原因），展开可看完整输出
- 底栏状态：冷启动 `◌ LSP starting <server>…`，执行中 `● LSP <server> · <action>`，结束后 `✓ …` 停留 5 秒
- `publishConfig.registry` 固定为 npmjs 官方源，避免误发到镜像
- 仅影响 TUI 显示，返回给模型的内容不变

## 0.1.0

- 基于 `@spences10/pi-lsp` 0.0.47（spences10/my-pi@fbee2bf6ad88）fork
- 新增用户级配置 `~/.pi/agent/polyglot-lsp.json`：覆盖、禁用、新增语言服务器
- 新增 Vue SFC 支持（`@vue/typescript-plugin` 自动探测）
- 新增 Java Lombok 自动注入（`jdtls --jvm-arg=-javaagent`）
- 改为直接发布 TypeScript 源码，测试迁移到 vitest
