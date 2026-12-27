# dsh-archive-desk · 归档工作台

> **Archived-conversation manager for DeepSeek Harness** — browse, restore, recycle, and permanently delete archived sessions.

[![npm](https://img.shields.io/npm/v/dsh-archive-desk.svg?style=flat)](https://www.npmjs.com/package/dsh-archive-desk)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/lumidesk/dsh-archive-desk)
[![license](https://img.shields.io/npm/l/dsh-archive-desk.svg?style=flat)](./LICENSE)

![dsh-archive-desk · 归档工作台](https://raw.githubusercontent.com/LumiDesk/dsh-archive-desk/main/docs/assets/social-preview.png)

DeepSeek Harness（DSH）只提供「归档」：它把会话 id 藏进 `~/.dsh/storages/workspace.json`，日志继续留在磁盘上，界面上再没有任何删除入口。这个插件补上后半段——**看得见、恢复得了、删得掉**，并且把同一套能力开放给 Agent。

## 界面

侧栏点「归档工作台」进入整页管理：「已归档」与「回收站」两个页签，支持按标题 / 摘要 / 项目搜索、排序、分页、多选与批量删除；删除默认进回收站，彻底删除要显式选择 + 知情确认。列表首次加载显示骨架屏，刷新时保留旧数据。

![归档工作台 · 已归档列表](https://raw.githubusercontent.com/LumiDesk/dsh-archive-desk/main/docs/assets/panel.png)

## 为什么需要它

| 不装插件                                                                 | 装上之后                                              |
| ------------------------------------------------------------------------ | ----------------------------------------------------- |
| 归档会话只能靠 `archivedFilter` 在侧栏里翻                               | 一个完整的管理页：状态、搜索、排序、分页、批量操作    |
| 想删只能手改 `workspace.json` + 手动删目录（还容易被运行中的宿主写回去） | 删除走注册表 API 与事务化文件操作，不会与内存状态打架 |
| 删错了无法恢复                                                           | 默认移入回收站，可恢复；彻底删除要二次确认 + 知情勾选 |
| Agent 完全够不着归档                                                     | `archived_conversations` 工具：列、删到回收站、恢复   |

## 能力

| 能力         | 说明                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------ |
| 归档列表     | 侧栏图标 → 中间整页，展示标题、摘要、项目、时间、体积、状态                                |
| 状态区分     | `运行中` / `失效` / 正常；状态只看宿主是否真有活动在跑，不把「加载在内存」当用户状态       |
| 搜索与排序   | 按标题 / 摘要 / 项目 / cwd / id 过滤；最近活动 / 体积 / 标题 / 归档顺序                    |
| 分页         | 每页 10 / 20 / 50，删除后自动校正页码                                                      |
| 批量操作     | 多选、当前页全选、选择全部筛选结果、批量删除/取消归档                                      |
| 取消归档     | 行内或批量把会话移出归档集合；文件不动，侧栏行回到原项目                                   |
| 删除确认     | 默认放入回收站；彻底删除需主动切换 + 勾选「不可恢复」                                      |
| 回收站       | 删除默认移入 `~/.dsh/archive-desk/trash/`，可恢复；分页、批量恢复/彻底删除/清空            |
| 损坏条目     | 回收站里缺 meta 或 payload 的条目仍可见，只允许删除                                        |
| 失效引用清理 | 指向已不存在会话的归档记录，一键移除（只删引用，不动文件）                                 |
| 会话菜单     | 会话「…」菜单里对已归档会话多一行「删除」，复用同一个确认弹窗                              |
| Agent 工具   | `archived_conversations`：`list` / `unarchive` / `delete`（进回收站）/ `trash` / `restore` |

### 状态是什么意思

| 状态     | 判定                                           | 能否删除               |
| -------- | ---------------------------------------------- | ---------------------- |
| `运行中` | DSH 的 `workspace/session-activity` 报告有活动 | 能，先停止这些工作再删 |
| `失效`   | 归档 id 存在，但 `sessions/` 下找不到目录      | 只能移除归档引用       |
| 正常     | 目录存在、宿主没有任何活动                     | 是                     |

状态只由 DSH 的 `workspace/session-activity` 决定，它聚合 turn / job / 定时任务 / 子 Agent。`sessions.get(id)`
只是「加载进了宿主进程内存」：这个注册表是进程级的，启动后看过的会话会一直留着，归档本身也不卸载会话，
所以它既不代表用户还开着，也不代表在运行。真有活动时，删除会先把它停掉。

### 删除到底做了什么

删除有两种模式。

**放入回收站（默认，由插件事务完成）**：

1. 有活动在跑就先派发并等待 `workspace/session-stop`，停掉 turn / job / 定时任务 / 子 Agent；
2. 会话目录移入回收站；
3. 删除投影缓存 `storages/session_projcache/sessions/<id>.json`（派生数据，可重建）；
4. 从所属 workspace 的成员列表里摘掉；
5. 从 `archivedSessionIds` 里移除；
6. 发出 `api-session/removed`，侧栏行立即消失。

**彻底删除（调用 DSH 0.4 官方接口）**：

1. 调用 `ctx.workspaceRegistry.deleteSession(id)`。停止并释放会话及 subagent / 侧边会话、等待写锁、删除持久化历史、清理 workspace 成员 / 归档 / pin / header 索引都由 DSH 自己完成；
2. 官方接口返回实际删除的 id 列表（根会话在前）；
3. 插件清理这些 id 的投影缓存与摘要缓存，并发出 `api-session/removed`；
4. 如果官方接口报告会话已不存在，插件只清理失效的归档引用，不再删文件。

停不下来的会话会被跳过并提示稍后重试；附件目录 `~/.dsh/attachments` 永不触碰（内容寻址、跨会话共享）。

### 性能

列表不重读所有日志：

- 一次扫描 `sessions/*` 建立会话路径索引；
- 列表摘要写入 `~/.dsh/archive-desk/summaries.json`，用「目录大小 + 最新 mtime」做条件缓存；
- 未命中的会话最多 4 路并发读取；
- 删除确认只查选中项（`inspect`），不拉全量列表；
- 客户端首次加载显示骨架屏，刷新保留旧数据，快速搜索会取消旧请求。

## 安装

```bash
# npm 包（推荐）：装进 web profile（dsh 会把参数转发给 pnpm）
dsh plugin --profile web add dsh-archive-desk
```

桌面端把 profile 换成 `desktop`：`dsh plugin --profile desktop add dsh-archive-desk`。也可以从本仓库源码安装：`dsh plugin --profile web add github:LumiDesk/dsh-archive-desk`，或在 DSH 里用 `plugin_manager` 的 `install_bundle` 指向本地目录。**从本地目录安装前先 `pnpm build`**，`dist/` 不入库。安装后出现在「设置 → 插件」，侧栏出现「归档工作台」图标。

插件已收录在 [dsh-plugin.org 插件市场](https://dsh-plugin.org/plugins/lumidesk/dsh-archive-desk)，条目里的安装命令与上面一致。

当前源码面向 DSH `^0.4.0-rc.1`（写入 `engines.dsh`，安装与激活时由 DSH 按运行版本校验）。DSH 0.4 的适配包括：

- `workspace/session-stop` 按新契约发送 `{ sessionIds: [id] }`，由活动停止提供方释放会话的写句柄与活动 Agent；
- 工作区目录改由 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 读取，不再使用已移除的 `Workspace.path`；恢复时优先按回收站中记录的 `workspaceId` 归位项目；
- 彻底删除直接调用官方 `workspaceRegistry.deleteSession()`，插件不再自行删除会话目录或清理注册表引用；
- Client 本地类型声明与 `Modal` 用法同步到 DSH 0.4 的 UI primitives。

插件仍只通过 DSH 公开的 `workspaceRegistry`（含 `deleteSession`）、`workspace/session-activity` 与 `workspace/session-stop` 接口工作；宿主缺少接口时，破坏性操作返回 `archive/unsupported`。DSH 0.3.x 及更早版本不在当前源码的兼容范围内。

### 从旧版升级

`1.1.0` 及更早版本只声明兼容 DSH `^0.3.0-rc.3`。升级到 DSH 0.4 后，它们会被标记为 `incompatible-version` 并跳过，必须安装包含本次 0.4 适配的新版本。安装后确认 profile 中实际加载的版本（桌面端）：

```powershell
(Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-archive-desk\package.json" -Raw | ConvertFrom-Json).version
```

然后**完全退出并重启 DSH**。web profile 把路径里的 `desktop` 换成 `web`。

如果仍在使用 DSH 0.3，历史版本 `1.1.0` 修复了 1.0.x 打开面板报 `archive/internal` 的问题；旧锁文件可能让不带版本的 `add` 继续解析到 1.0.1，请显式安装 `dsh-archive-desk@1.1.0`。

## 使用

1. 点侧栏的「归档工作台」→ 打开管理页；「已归档」列出全部归档会话，「回收站」是待清理的。
2. 勾选会话 →「删除」→ 选「放入回收站」或「彻底删除」→ 确认；也可以点「取消归档」把它移出归档集合。
3. 取消归档只改 `archivedSessionIds`，不移动/删除文件；侧栏行会回到原项目。
4. 已归档会话的「…」菜单里也有「删除」，点了会跳到管理页并弹出同一个确认框。
5. 运行中的会话不参与批量勾选；要删它，用它自己的「…」菜单或 Agent 工具，插件会先停止它的工作。
6. 顶部横幅会提示有多少条引用已经失效（日志被删但归档 id 还在），点按钮一键清掉。
7. 回收站里可以单行或批量恢复、彻底删除，也可以清空整个回收站。

给 Agent 用：

```jsonc
{ "action": "list", "query": "登录", "limit": 10 }          // 看
{ "action": "unarchive", "ids": ["session-…"] }             // 取消归档，文件不动
{ "action": "delete", "ids": ["session-…"], "confirm": true } // 删到回收站
{ "action": "trash", "limit": 20 }                           // 看回收站
{ "action": "restore", "trashIds": ["2026…-session-…"] }     // 恢复
```

彻底删除**不开放给工具**：批量、不可恢复的操作留给人在面板里做。

## 无配置

这个插件没有 `settings.json`、插件配置页或环境变量开关。

- 每页条数、排序是页面上的可见控件，默认 20 / 最近活动，不持久化；
- Agent 只能删到回收站，彻底删除只由人操作；
- 摘要长度、批量上限、回收站分页等是代码常量，不是部署旋钮。

理由很简单：归档管理工具的安全边界应该由代码固定，而不是让用户或部署者去调一个可能被误改的开关。

## 权限与安全

插件是本地用户态工具：没有账号、没有网络请求、没有遥测。

| 范围                   | 行为                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `~/.dsh/sessions/*`    | 读取标题 / 摘要 / 时间 / 体积；放入回收站时移动会话目录；彻底删除交给 DSH 官方 `deleteSession` |
| `~/.dsh/storages/`     | 只通过 DSH 注册表 API 增删会话、归档 id 与 workspace 成员，不直接改 `workspace.json`           |
| `~/.dsh/archive-desk/` | 写回收站、摘要缓存（`summaries.json`）与启动诊断（`last-boot.json`）                           |
| `~/.dsh/attachments`   | 不读写（内容寻址、跨会话共享）                                                                 |

破坏性操作一律要人工确认：删除默认进回收站，彻底删除必须主动切换并勾选「不可恢复」；Agent 工具只能删到回收站。

## 技术栈

| 层          | 选择                                                          | 为什么                                                                                                    |
| ----------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 语言        | TypeScript（`strict`，ESM）                                   | 插件要碰会话日志、注册表与文件系统，类型是最便宜的护栏                                                    |
| Host 构建   | `tsc` → `dist/index.js`                                       | 不需要打包器；Node 直接加载 ESM                                                                           |
| Client 构建 | `esbuild` → `dist/client.js`（minify）                        | 浏览器半必须是单个 `__ModuleLoader__` 工厂文件                                                            |
| Client UI   | `@deepseek-ai/dsh-client-ui-primitives`（external）+ React 19 | 复用宿主的 Modal/Toast/Button/Tabs，自动跟随主题；不打包第二份 React 或组件                               |
| 传输        | 自注册 HTTP 前缀路由 + WebServer `auth: 'required'`           | 准入由 WebServer 统一执行；宿主的 `connection.rpc.handle` 在组合 profile 里不可用（见 docs/设计.md §4.2） |
| 状态        | `ctx.workspaceRegistry` 的公开 API                            | 直接改 `workspace.json` 会被宿主内存状态覆盖                                                              |
| 活动判定    | `workspace/session-activity` 瀑布                             | 与 DSH 自己的归档准入一致，不会把「已加载」当成「运行中」                                                 |
| 彻底删除    | `workspaceRegistry.deleteSession()`                           | 由 DSH 负责停止释放、子会话级联、写锁与持久化清理，插件只清派生缓存并更新界面                             |
| 存储        | 文件系统（回收站两阶段写入 + 摘要缓存）                       | 会话本身就是目录，移动目录比复制快且原子                                                                  |
| 测试        | `node:test`（零依赖）+ 宿主自己的 `assertSupportedJsonSchema` | 测试直接跑 TS，工具 schema 用宿主同一个校验函数把关                                                       |
| 质量        | Prettier + ESLint + Commitlint + Husky/lint-staged            | 提交前自动格式化、检查、校验提交信息                                                                      |

## 工程结构

```
src/host/index.ts        Host 入口：HTTP 路由、能力探测、工具注册、启动诊断
src/host/service.ts      业务：列表 / 删除事务 / 恢复 / 清空 / 清理失效引用
src/host/paths.ts        路径解析、id 校验、体积/指纹、跨卷与越界保护
src/host/cache.ts        列表摘要缓存（summaries.json）
src/host/trash.ts        回收站存储（两阶段写入 + 恢复事务 + 损坏条目）
src/host/tool.ts         Agent 工具定义（lossless JSON + 结构化摘要）
src/host/diagnostics.ts  启动诊断（~/.dsh/archive-desk/last-boot.json）
src/client/index.tsx     侧栏图标、槽位注册、会话菜单项、样式注入
src/client/page.tsx      管理页：Tabs、表格、分页、选择、加载态
src/client/dialog.tsx    删除/清空确认弹窗
src/client/api.ts        HTTP 调用与错误
src/client/locales.ts    zh/en 字典
src/client/styles.ts     面板 CSS（主题 token）
scripts/build-client.mjs 把 Client 打成 __ModuleLoader__ 期望的单文件
dist/                    构建产物（不入库；安装/发布前先 pnpm build）
docs/设计.md             设计与取舍的唯一出处
```

## 开发

```bash
pnpm install
pnpm build        # host(tsc) + client(esbuild)；改完 src/ 必须构建
pnpm typecheck
pnpm lint
pnpm test         # node --test，零测试依赖；会先自动 build
pnpm format
```

提交走 Conventional Commits，Husky 在 `pre-commit` 跑 lint-staged、在 `commit-msg` 跑 commitlint。

### 发版

```bash
pnpm release patch          # 递增补丁版本（minor / major / 显式版本号同理）
pnpm release minor --dry-run
```

脚本 `scripts/release.mjs` 会依次做：工作区干净检查 → 目标版本未被占用检查 →
`typecheck` / `lint` / `test` → `npm version`（提交并打 `vX.Y.Z` tag）→ `npm publish` →
推送提交与 tag → `gh release create --generate-notes`。任何一步失败都会停下并打印下一步该做什么。

> npm 11 的分阶段发布 + Security key（passkey）意味着 `npm publish` 必须在**能打开浏览器的交互式终端**
> 里完成授权；在 CI 或非交互 shell 里会得到 `EOTP`。脚本遇到这种情况会保留版本提交与 tag，并提示你
> 手动完成 `npm publish` 后再推送。

若手动 `npm publish` 成功，别忘了补上版本脚本后续的两步：

```powershell
git push origin HEAD
git push origin vX.Y.Z
gh release create vX.Y.Z --generate-notes --title vX.Y.Z
```

可选参数：`--dry-run`、`--no-checks`、`--no-publish`、`--no-push`、`--no-release`、`--allow-dirty`。

## 排查

面板不出现时先看 `~/.dsh/archive-desk/last-boot.json`：它按顺序记录 `apply-start` →
`injected` → `registered` → `tool-registered`，以及每一步可见的 Host 服务；失败会留下
`bind-error` / `tool-error` 和错误文本。

### 插件未加载或面板不出现

先确认插件版本与 DSH 版本匹配：本仓库当前源码要求 DSH `^0.4.0-rc.1`；`1.1.0` 及更早版本只支持 DSH 0.3，
在 0.4 上会被 `engines.dsh` 拒绝而跳过。核对 profile 中
`node_modules/dsh-archive-desk/package.json` 的 `version` 与 `engines.dsh`，再完全重启 DSH。

如果运行在 DSH 0.3 上且打开面板提示「加载失败：内部错误」，说明 profile 里仍是 1.0.x，请按上文升级到 1.1.0。
`last-boot.json` 里的 `registered` / `tool-registered` 只能说明 Host 已激活，不能代替版本确认。

如果点击删除后提示该会话正忙，可能是放入回收站时活动两秒内未停下，或彻底删除时官方
`deleteSession` 等待释放 / 写锁超时。稍后重试即可；彻底删除的等待上限由宿主的 `deleteReleaseTimeoutMs` 控制。

## 已知限制

- 恢复后侧栏行要等下一次会话列表刷新才回来（面板里的列表立刻更新）。
- 放入回收站时，有活动在跑会先停掉其工作，两秒内没停下来的会被跳过；彻底删除由官方 `deleteSession` 负责停止与等待释放，超时则跳过，稍后重试即可。
- 只处理已归档会话；未归档的请先归档。
- 回收站是全局的（`~/.dsh/archive-desk`），不跟随项目。
- 彻底删除仅限人工在面板操作，Agent 工具不提供。
- 彻底删除的释放空间只统计根会话目录；随官方接口一并删除的子 Agent / 侧边会话目录不计入。
- 失效引用只能移除引用，不保证能恢复文件。

## License

MIT © 2026 Lumi Desk
