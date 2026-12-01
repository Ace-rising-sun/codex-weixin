# 开发说明

`runtime/weixin.mjs` 负责微信消息，`media.mjs` 处理加解密与上传下载，`media-flow.mjs` 连接媒体和 Agent，`daemon.mjs` 管理队列与 Codex。`outbox.mjs` 负责持久化后逐条回传，`tasks.mjs` 管理账号标识、短编号、状态与重启恢复，`memory.mjs` 管理手动与受控自动记忆，`memory-worker.mjs` 负责低优先级持久队列，`memory-extractor.mjs` 负责隔离的临时 Codex 结构化提炼。`platform.mjs` 和 `service.mjs` 管理系统差异。`settings.mjs` 提供设置、任务记录与历史三个 MCP App 入口。

本机凭证与任务数据使用 `CODEX_WEIXIN_HOME` 指定的私有目录。测试在隔离目录运行，禁止以真实账号数据作为 fixture。`CODEX_WEIXIN_CODEX` 可指定 CLI，`CODEX_WEIXIN_FFMPEG` 可指定已有 FFmpeg。

最终回复可用以下指令发送真实产物。指令行会被移除，其他文字保留。

```text
WEIXIN_MEDIA: {"path":"/absolute/path/report.pdf","kind":"file"}
WEIXIN_MEDIA: {"path":"C:\\workspace\\report.pdf","kind":"file"}
WEIXIN_VOICE: {"text":"这是要朗读的内容"}
```

`kind` 支持 `auto`、`image`、`voice`、`video`、`file`。语音文本单条最多 500 字。按文件发送较长音频时可用 `file`。

发包前运行 `npm run check`、`npm test`、`npm run test:platform`，再从 Git 克隆中运行 `npm run package`。源码包从当前提交的发布清单生成。工作区中的依赖、微信数据、模型缓存和日志留在本机，归档使用固定所有者信息并排除文件系统扩展属性。FFmpeg 二进制不进入源码包，由安装者通过 npm 获取；若改变分发方式，应先核对所用 FFmpeg 构建的许可与源码义务。

版本同时更新 `package.json`、锁文件、插件清单和运行时元信息。CI 检查前三者一致，标签发布检查 `v` 前缀的版本一致。跨平台 CI 成功后再标记版本发布。


## 执行、回传与记忆边界

执行 worker 依次处理输入媒体、冻结的记忆快照、Codex 回合及产物准备。结果和附件快照与初始 outbox 条目一起保存成功后才启动回传 worker；下一个 Codex 回合可在上传期间运行。回传 worker 按入队顺序串行发送，逐附件、逐段文字在提交前标记 sending、发送接口成功响应后标记 sent；不确定结果标记 unknown 且不自动重试。重启只继续确定尚未开始的 pending 回传，不重跑 completed/interrupted 回合，不继续 sending/unknown 条目。`/result` 是读取，明确附件重发是新的 outbox 尝试，保留原尝试状态。

对安装/卸载公开的忙碌状态包含执行、排队、回传及待完成的记忆 I/O；安装/停止/卸载沿用该状态。回传用自己的取消信号，`/stop` 不会误取消前一个任务的上传。关闭进程前将活动回传标为 unknown。入站命令、设置与确认状态由后台 mutation 队列串行处理，记忆读写还在 MemoryStore 内串行并以同目录临时文件 rename 原子提交；不提供多实例共享同一自定义记忆目录的写入保证。

记忆是微信通道的独立 application context，不加入宿主全局 Codex 配置，也不从附件或助手输出自动提取。每轮保留精选条目的正文快照供 `/memory used` 回查；删除只影响未来精选，不改写已有聊天与任务审计。本人语音改动先记录待确认操作，文字确认后将操作去重标识与条目一起保存。备份携带账号哈希和去重记录，不含机器人凭证；恢复拒绝跨账号和同编号不同内容。常驻最多 4 条，精选最多 8 条且格式化内容不超过 1200 字符。

发布前检查源码、所有新增 fixture 和归档：只能使用合成账号、合成记忆和临时目录。开发和平台烟测必须使用隔离 CODEX_HOME / CODEX_WEIXIN_HOME，不能停止真实微信服务。

## 0.7.0 自动记忆

自动记忆不从会话历史回填，只接收本批直接本人文字或单条语音转写；收集材料、附件与模型回答不进入来源。提炼与提交分离，模型只产生至多三项候选。MemoryStore 校验来源、类别和作用域、目标编号及 revision；手动更改推进文档 revision 和来源截止时间。工作区由插件冻结，模型只能在 global/workspace 之间选择，不能指定账号或机器路径。

队列状态 pending→running→prepared→completed。running 重启变 unknown，不重发模型请求；prepared 可以只重做带同一操作 ID 的本地提交。前台任务和配置变更取消提炼；提交回调与 rename 前检查 generation/account/directory/enable 状态。模型调用不在全局 mutation 或 MemoryStore 串行区内等待。队列只保留最多三批待办、最近三十条结果，结束后清除原始提炼批次。

v1→v2 在内存中规范化；首次写入前保留不可覆盖的旧格式备份。v2 恢复按手动条目合并，旧操作幂等记录保留，建议与撤销记录不从备份恢复。自动变更撤销以条目 revision 校验；用户手动修改、删除清理其撤销正文和相关建议。备份、旧聊天与任务审计不因删除当前条目而修改。

临时 Codex exec 忽略用户配置，仅白名单复用模型连接、认证环境与系统启动变量；禁用任务工具、项目文档、插件、MCP、网页、Hooks、宿主记忆。Codex 必需的 code-mode host 基础设施保留，异常工具事件会使本次提炼失败。检测事件不等于事前隔离证明，发布仍需真实 CLI 参数与合成输入验证。模型连接不支持带查询参数的 URL；失败只影响后台学习。

## 0.7.1 界面边界

设置使用轻量 settingsStatus，只读轮询不返回任务正文或会话历史；旧 status 接口保留兼容。独立 tasks/task 端点按当前绑定账号筛选，列表每页最多20条，只返回标题与状态元数据，详情在展开时读取。异步附件检查后重新核对绑定账号。

设置各大项默认使用原生 details 折叠；表单更改集中保存，后台更新不覆盖未保存输入。任务列表按编号复用节点，刷新保留展开和结果；搜索请求使用版本号排除乱序响应，关闭页面停止轮询。诊断与文件路径放在二级项。


### 弹窗尺寸

三个资源通过 `runtime/app-view.mjs` 的 `appHtml` 在明确的 app-layout 槽位交付内容高度观察器，采用企微插件在 Codex 原生设置中使用的自然文档模式。`main` 不设 height、max-height 或内部页面滚动；弹窗裁切与滚动由宿主管理。不要根据宿主 maxHeight 限制内容本身，也不要按根节点或 iframe 的旧高度反向调整页面。

观察器只读取 `main.getBoundingClientRect()` 的实际高度；按帧合并、向上取整并去重通知，忽略隐藏内容，关闭后释放观察器和排队帧。`html` 保留稳定滚动条槽以减少宽度变化造成的折行。任务结果不另建滚动层。开发预览必须使用 `appHtml` 并模拟宿主外层滚动，不能再用直接裁切 iframe 的模型代替原生宿主验收。不要在重读任务详情前清空已有结果。设置标题展示界面自身版本，区分界面资源与后台服务版本。
