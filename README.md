# omp-chat

**一个聊天窗口，旁边挂着一本笔记。** 模型能看见你的项目文件，但改不动它们。

零运行时依赖 · 3,939 行前端与后端 · 纯 Markdown 存储 · 单文件服务

```bash
git clone https://github.com/BalderSKY/omp-chat.git && cd omp-chat
./src/chat ~/your/project      # 开窗
```

---

## 这是什么

不是笔记应用，不是 IDE 插件，不是通用聊天客户端。

它解决一个具体问题：**边看代码边想清楚要做什么**。你打开一个工作区，模型可以
`read` / `grep` / `glob` 你的文件、能上网搜，然后在右边那本笔记本里，你们一起
把讨论沉淀成 Markdown。

对话和笔记都落成文件。`git diff` 能看见它们，`rsync` 能带走它们，任何编辑器
能打开它们。

## 三个不妥协

**1. 模型读得见，改不动。**
写入、改文件、执行命令在配置层被 deny，不是靠提示词请求它"不要"。工具集是
`read,grep,glob,web_search`——纯输入。要看代码是功能，改代码是另一类产品。

**2. 笔记不跟启动目录走。**
笔记固定在 `$OMP_CHAT_DATA/notes`。你在 `~/a` 还是 `/tmp` 启动，看到的是同一本。
早期版本按 cwd 存，结果换个目录就像所有笔记被删——这类设计错误不该留给用户发现。

**3. 零依赖。**
没有 `node_modules`。Markdown 渲染、HTML 转文本、YAML 解析、拖拽、状态管理
全部手写。代价写在 [COMPARISON.md](docs/COMPARISON.md)，收益是十年后它大概率还能跑。

## 架构：三个平面，一条数据流

```
index.html   接线层    事件 → dispatch → render（不含业务逻辑）
 ├── kernel.js   平面 A  纯状态核：零 DOM / 零 I/O / 零时钟
 ├── view.js     平面 B  无状态投影：View = f(state)，只读 state 只写 DOM
 └── io.js       平面 C  唯一允许 I/O 的地方
server.mjs   HTTP + ACP 网关
```

```
DOM 事件 → dispatch → reduce(state, action) → renderAll(state) → 副作用
              ↑纯            ↑纯                    ↑纯          ↑仅此处
```

这不是分层审美，是**可测性的物理前提**：`kernel.js` 里出现 `document`、
`window`、`fetch`、`localStorage`、`setTimeout` 任一即为违规，所以整套状态推演
能在无头 node 里跑完。时间由调用方注入（`threadSections(state, now)`），
`reduce` 里读时钟就是 bug。

五条铁律和三个踩过的坑写在 [docs/ARCHITECTURE-RULES.md](docs/ARCHITECTURE-RULES.md)。

## 为什么"文件系统即数据库"

```
~/.omp-chat/
  threads/<id>.json          对话
  notes/
    notebooks.json           索引（缓存，不是真相）
    <nb>/<note>.md           正文；首行 `# 标题` 才是真相
    <nb>/<note>.sources/     该笔记的来源快照
```

索引只是缓存。删掉 `notebooks.json` 不会毁掉笔记——正文还在，标题从首行重算。
这是刻意的降级路径：**唯一的真相必须是人能直接读懂的格式**。

写入一律 `temp file → rename`（同目录，原子）。笔记写入带 `baseMtime`，
mtime 对不上返回 409 而不是覆盖——外部编辑器改过就提示，不静默吃掉。

## 它怎么跟模型说话

不直连任何 provider。`omp` 以 ACP（Agent Client Protocol）子进程运行，
JSON-RPC over stdio：

```
浏览器 ──SSE── server.mjs ──JSON-RPC/stdio── omp --profile <p> acp
```

好处：模型目录、鉴权、重试、provider 差异全在 `omp` 侧，本项目只消费事件
（`delta` / `thought` / `tool_call`）。思考过程折叠在气泡上方，工具调用逐条可查。

代价很实在：**没有 `omp` 就跑不起来**。要接别的后端，得实现同样的 ACP 客户端面。

## 安全模型

- 绑定 `127.0.0.1`，无 token（见 COMPARISON §5，共享机器别用）
- 所有资源 id 过 `/^[a-z0-9_-]+$/i`，`resolve()` 后再验前缀，穿越返回 400
- 静态文件白名单，不提供目录服务
- 单文件 2 MiB 上限
- 索引损坏返回 500 且**不自动覆盖**——宁可报错，不吞数据

## 快速开始

需要 Node ≥ 22 和一个可用的 `omp`。

```bash
# 1. 准备一个隔离 profile（避免 coding-agent 规则混进对话）
omp profile add chatonly

# 2. 跑起来
./src/chat ~/your/project              # 开窗（Windows Chrome --app / WSLg / 浏览器）
./src/chat --no-window ~/your/project  # 只起服务
PORT=3800 node src/server.mjs          # 最裸的方式
```

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | 8787 | 监听端口 |
| `OMP_CHAT_CWD` | 进程 cwd | 模型读文件的视角 |
| `OMP_CHAT_DATA` | `~/.omp-chat` | 对话与笔记的根 |
| `OMP_CHAT_NOTES` | `$OMP_CHAT_DATA/notes` | 笔记目录；可放同步盘 |
| `OMP_CHAT_PROFILE` | `chatonly` | 传给 omp 的 profile |
| `OMP_CHAT_MODEL` | 目录首个 | 固定默认模型 |
| `OMP_CHAT_TOOLS` | `read,grep,glob,web_search` | 工具白名单 |
| `OMP_CHAT_READ_ONLY` | — | `1` = 纯对话，无工具 |

## 开发

```bash
bash scripts/check.sh     # 测试 + 残留检查 + 密钥/私有路径扫描
```

5 个测试用例，两个维度：`kernel` 的纯函数推演，以及笔记存储的真实子进程
HTTP 往返（默认目录、跨目录共享、旧布局收养、索引不被覆盖）。

没有测试框架。`node --test` 够用，而且不受上游版本漂移影响。

## 上下文与出处

这个项目从一次个人需求长出来：需要一个能把**讨论**和**代码**放在同一屏、
又不会顺手改坏仓库的地方。设计取舍记录在 `docs/specs/`。

**它明确不做的事**（以及和成熟产品的差距）都写在 [docs/COMPARISON.md](docs/COMPARISON.md)。
先读那份再决定要不要用——比读完 README 才发现缺双向链接要省时间。

## License

MIT
