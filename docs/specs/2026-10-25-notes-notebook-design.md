# 笔记学习栏设计

日期：2026-10-25
状态：已实现，并完成三层架构重构（2026-10-25 第二轮）

## 1. 目标

在 omp-webchat 里加入一个**笔记子系统**，让人可以一边和模型对话，一边翻阅、修改笔记；笔记能挂外部来源（文件、网页、粘贴的文字），模型在对话中能读到这些内容。

参照 Gemini 笔记（用户提供的两张截图）：左侧笔记本/笔记列表，中间对话区，每条笔记有自己的来源集合。

**成功标准**

- 能新建笔记本、写笔记、改笔记，改动立刻落盘成 `.md` 文件。
- 来源能从三种途径加入：上传本地文件、填网址（抓正文）、直接粘贴文字。
- 在笔记上下文中提问，模型能读到「当前笔记」和它的来源。
- 笔记和来源都是普通文件，用 Obsidian 或 VSCode 打开同一目录能继续编辑。

## 2. 关键决策（已与用户确认）

| 决策点 | 选择 | 理由 |
|---|---|---|
| 存储 | 工作区里的 Markdown 文件夹 | 零数据库，模型可直接 read，外部编辑器可打开 |
| 编辑 | 内置 Markdown 编辑器 + 实时预览 | 无依赖，自己实现 |
| 来源 | 转成文本存到笔记旁，对话时按需读取 | 避免每轮全文塞 prompt 烧 token |
| 布局 | 笔记树进左栏 Tab；正文右栏按需出现 | 常驻三栏会永久占屏，笔记只在要读要写时才需要宽度 |
| 上下文 | 自动带上当前笔记路径，模型自己读 | 不增加每轮 token |

## 3. 数据模型

笔记是**文件系统即数据库**。目录固定，不随启动目录变化：

```
~/.omp-chat/                 # OMP_CHAT_DATA，可用 OMP_CHAT_NOTES 单独覆盖笔记目录
  threads/                   # 对话
  notes/
    notebooks.json           # 笔记本与笔记的索引
    <notebook-id>/
      <note-id>.md           # 笔记正文
      <note-id>.sources/     # 该笔记的来源
        <source-id>.md       # 抓取/粘贴来的文本，带 frontmatter
```

**为什么不在工作区里**：初版把笔记放在 `<启动目录>/.notes`，于是换个目录启动就像所有笔记被删了——笔记应用不能这样。现在笔记只认 `OMP_CHAT_NOTES`（默认 `$OMP_CHAT_DATA/notes`），跟启动目录彻底解耦：同机任意目录启动看到的是同一批笔记。

**旧布局的一次性收养**：启动目录下若存在旧版 `.notes/notebooks.json`，且目标目录还没有索引，服务启动后第一次读索引时把整棵目录**复制**过去（不移动——原目录留给用户核对后再删，复制中断也不会毁掉唯一副本）。

**notebooks.json**

```json
{
  "version": 1,
  "notebooks": [
    {
      "id": "nb_01",
      "name": "逆向工程",
      "createdAt": "2026-10-25T10:00:00Z",
      "notes": [
        { "id": "note_01", "title": "Unicorn 模拟执行", "updatedAt": "..." }
      ]
    }
  ]
}
```

**来源文件的 frontmatter**

```markdown
---
source: web
url: https://example.com/article
title: 文章标题
fetchedAt: 2026-10-25T10:00:00Z
---

正文……
```

`source` 取值：`file` | `web` | `paste`。

**为什么用 id 而不是直接用文件名**

标题会改，文件名跟着改会导致引用断裂。id 稳定。

**标题的唯一真相源是文件正文第一行的 `# 标题`。** `notebooks.json` 里的 `title` 只是索引缓存，用于列表渲染；写入时服务端解析正文首行回填索引。二者不一致时以正文为准。`updatedAt` 同理，取文件 mtime。

## 4. 服务端接口

全部挂在现有 `server.mjs` 的 HTTP server 上，沿用它的 `json(res, status, body)` 风格。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/notebooks` | 读索引，返回笔记本与笔记树 |
| POST | `/api/notebooks` | 新建笔记本 `{name}` |
| POST | `/api/notebooks/:nbId/notes` | 新建笔记 `{title}` |
| GET | `/api/notes/:nbId/:noteId` | 读笔记正文 |
| PUT | `/api/notes/:nbId/:noteId` | 写笔记正文 `{content}` |
| DELETE | `/api/notes/:nbId/:noteId` | 删除笔记及其来源 |
| GET | `/api/notes/:nbId/:noteId/sources` | 列出来源 |
| POST | `/api/notes/:nbId/:noteId/sources` | 添加来源 `{kind, url?, content?, filename?}` |
| DELETE | `/api/sources/:nbId/:noteId/:srcId` | 删除来源 |

**安全约束（必须实现）**

- 所有 `:nbId` / `:noteId` / `:srcId` 必须匹配 `/^[a-z0-9_-]+$/i`，否则 400。防止路径穿越。
- 解析后的绝对路径必须以笔记根目录（`OMP_CHAT_NOTES`）为前缀，用 `resolve()` 比较，再二次校验。
- 单文件大小上限 2 MiB，超过返回 413。
- 笔记根目录不存在时自动创建。

**网页抓取**

`POST sources` 带 `kind: "web"` 时，服务端自己 fetch 该 URL，把 HTML 转成纯文本：
去 `<script>`/`<style>`、取 `<title>`、压缩空白。**不引入 HTML 解析库**，用正则做保守清洗（够用即可，不做完整 DOM）。

超时 10 秒，非 2xx 或无正文则返回 502 并带上原因。

## 5. 前端

**最终布局与最初设想不同。** 初版做成"笔记栏常驻 + 正文右栏常驻"的四栏，被否定：笔记不是一直需要看的东西，常驻等于永久浪费屏宽。最终形态：

```
┌────────────┬───────────────────────┬──────────────┐
│  左栏      │       对话区          │  笔记正文     │
│ 对话/笔记  │      弹性占满         │ 420px 按需    │
│   Tab      │                       │              │
└────────────┴───────────────────────┴──────────────┘
```

- **左栏**顶部两个 Tab：「对话」显示会话列表，「笔记」显示笔记本树。同一块位置，切着看。
- **笔记正文栏** `#note-pane` 默认 `hidden`，点笔记才出现，关闭即消失，对话区立刻收回全部宽度。
- **来源**不是独立面板，挂在正文下方的 `#src-panel` 里（最高 34% 高），因为来源是笔记的附属物。
- **窄屏**（`max-width: 1080px`）笔记栏改为 `position: fixed` 浮层 + `#note-scrim` 遮罩，点遮罩关闭。

**笔记树结构**

- 顶部：「＋ 新建笔记」
- 笔记本可折叠（折叠状态存内存，不持久化）
- 点笔记 → 右栏滑出

**编辑器**

`textarea` + Markdown 预览，复用现有 `md()`。默认「编辑」，按钮切「预览」，不做分屏。

改动 800ms 防抖后 `PUT`。**切换笔记或关闭面板前必须先 flush 未决的保存**，否则防抖窗口内的编辑会落到错误的笔记或丢失。

**与对话的联动**

选中笔记时前端持有 `currentNotePath`，发消息带上：

```json
{ "threadId": "...", "message": "...", "model": "...",
  "notePath": "~/.omp-chat/notes/nb_01/note_01.md" }
```

服务端在 `session/prompt` 的消息文本前拼四行路径提示（**进程启动时 system prompt 已固定，无法按会话改**，所以只能随消息走）：

```
你正在协助用户整理一条笔记，回答时优先参考它。
笔记文件：<path>
它的来源目录：<path-去.md>.sources/
需要引用时用 read/grep 打开这些文件；读不到就直说，不要猜测笔记内容。
```

只给路径不给正文，避免每轮烧 token；AI 回复与 transcript 存的是原始消息，不含前缀。

**拖拽**

侧栏、对话列、笔记正文三处边界共用一个 `dragEdge(handle, {axis, min, max, read, preview, commit, disabled})` 原语。差异只在三处：宽度对指针位移的倍率（对话列居中，故为 2；笔记向左增长，故为 -1）、预览写哪个 CSS 变量、手势结束时持久化到什么。双击复位由该原语统一处理。

## 6. 错误处理

| 情况 | 表现 |
|---|---|
| 笔记根目录不存在 | 自动创建，返回空索引 |
| 启动目录有旧版 `.notes/` | 首次读索引时整棵复制到笔记根目录，原目录保留 |
| 索引 JSON 损坏 | 返回 500 + 原始错误；不自动覆盖，避免丢数据 |
| 笔记文件被外部删除 | 读取返回 404，前端标红并提示「文件已不存在」 |
| 网页抓取失败 | 502 + 原因，来源不写入 |
| 保存冲突 | 以文件 mtime 判断；若外部改过，前端提示「文件已被外部修改」，给「覆盖 / 重新加载」两个选择 |
| 路径穿越尝试 | 400，不触碰文件系统 |

## 7. 验证记录

实际执行的验证（非计划）。**没有引入测试框架**：这个项目没有测试基建，用 curl 打接口 + 浏览器实测接口行为。

**服务端（curl 实测，全部通过）**

| 项 | 结果 |
|---|---|
| 空索引自动建根目录 | `{"notebooks":[]}` |
| 旧版 `.notes/` 收养 | 从 `/tmp/mig-test/ws/.notes` 复制到数据目录，原目录保留，读回正文一致 |
| 建笔记本 / 建笔记 / 读回 | 内容与标题一致 |
| PUT 改标题 → 回填索引 | `# 新标题` → `"title":"新标题"` |
| baseMtime 不符 | `409 {"error":"conflict"}`，原文未被改写 |
| 路径穿越 `..%2F..%2Fetc` | `400 {"error":"invalid id"}` |
| 索引损坏 | `500 {"error":"corrupt index"}`，且文件字节未变 |
| 超 2 MiB | `413` |
| 网页抓取 | 真实站点抓到 `<title>`，正文剥标签 |
| 删除笔记 | 连带删 `.sources/` 并从索引移除 |

**前端（浏览器实测）**

- 点笔记 → 右栏出现、标题正文来源同步
- 编辑 → 800ms 后显示「已保存」，磁盘文件已变
- 切换笔记时未决保存落到**原**笔记（竞态已测：改完立刻切走，标记文字在原文件里）
- 关闭面板 → 预览状态与选中态复位，对话区收回宽度
- 三处边界拖拽与双击复位
- 窄屏 900px：笔记浮层 + 遮罩可关，无横向滚动
- 端到端：选中笔记后提问，模型读文件并答出正文最后一行

## 8. 不做的事

- 双向链接 `[[wiki]]` 与关系图
- 全文搜索（先用浏览器 Ctrl+F，笔记量小）
- 版本历史
- 嵌入真正的 Obsidian（它没有 Web 版，只能唤起外部程序）
- 附件二进制预览（图片/PDF 只存路径，不做内嵌渲染）

## 9. 风险

| 风险 | 缓解 |
|---|---|
| 正则清洗 HTML 对某些站点失效，抓到一堆导航文字 | 优先取 `<article>` / `<main>` 区域；失败时保留原文并提示「抓取质量可能不佳」 |
| `index.html` 已 ~2700 行，再加会过大 | 本版仍内联；下次再扩功能前应先拆出 `notes.js`（未做） |
| 窄屏三栏挤成一团 | 已实现：<1080px 时笔记栏变浮层 + 遮罩 |
| 自动保存与外部编辑冲突 | mtime 比对 + 明确提示，不静默覆盖 |

---

## 10. 三层架构重构（第二轮，已完成）

首版把全部前端逻辑内联在 `index.html`（2728 行），业务状态散落在 14 个模块级
`let` 与 10 个 `document.body` 布尔类中，且 `settings` 与界面类各画一遍同一批
样式。第二轮按「纯核 / 投影 / 外环」切割。

**文件拓扑**

| 文件 | 平面 | 职责 | 硬约束 |
|---|---|---|---|
| `kernel.js` (187 行) | A 纯核 | `AppState`、`reduce`、派生查询、时间分桶 | 零 DOM / 零 I/O / 可无头测试 |
| `view.js` (154 行) | B 投影 | 所有渲染函数 | 只读 state，不得 dispatch |
| `io.js` (69 行) | C 外环 | fetch、localStorage | 唯一允许 I/O 之处 |
| `index.html` (2565 行) | harness | 事件接线、聊天流式渲染 | 不含笔记业务逻辑 |

**数据模型**

```js
AppState = {
  entities: { threads, notebooks, notes, sources },  // 归一化 Map，按 id 索引
  ui: { currentThread, currentNote, noteMode, filter, panels },
  prefs: { theme, density, ... },
}
```

**消除的具体复杂度**

| 之前 | 之后 | 收益 |
|---|---|---|
| `currentNb` + `currentNote` 双字段 | 只有 `currentNote`，`nbId` 反查 | 消除手工同步 |
| 时间分桶 4 处魔法数字、5 次 `Date.now()` | `BUCKETS` 累计区间表 + `now` 注入 | 边界改一处 |
| `density` 三值拆成 `compact`+`loose` 两布尔 | `data-density` 单属性单值 | 非法状态不可表示 |
| `pinned` 每帧两次 `JSON.parse` | 实体字段，启动解析一次 | 消除热路径解析 |
| `renderThreads` 与 `renderNotebooks` 两套同构 | `renderTree` 一个原语 | 一处实现 |
| `notesApi` 8 个 fetch 透传 + 两套错误协议 | `api` 统一 `{ok,status,data,error}`，永不抛 | 一个协议 |
| `settings` 对象与 `renderChrome` 双画 body 类 | `settings` 是 `state.prefs` 的 Proxy | 单一真值 |
| 409 冲突用 `confirm()` 阻塞 | 状态文本提示 | 不再冻结页面 |
| 3 个设计原型 (1529 行) | 删除 | 净减 1529 行 |

**测试**：`test/kernel.test.mjs`，24 条断言，`node --test` 无依赖。覆盖分桶边界、
置顶分组、过滤、切换笔记重置预览态、reducer 不可变性、未知 action 幂等、
来源裁剪。这是项目首次具备不依赖浏览器的可测逻辑。

**已知遗留**：`index.html` 仍内联聊天流式渲染与设置面板（约 2500 行）。笔记子系统
已完全迁出，聊天部分是下一轮的对象。

**踩过的坑**：`settings` Proxy 的 `ownKeys` 返回了重复键（`sidebarCollapsed` 同时
存在于 `DEFAULTS` 与手工追加列表），导致 `JSON.stringify` 抛
`TypeError: trap returned duplicate entries`，偏好设置静默不落盘。修法是把
`sidebarCollapsed` 从 prefs 彻底移出——它本就属于 `ui.panels`。
