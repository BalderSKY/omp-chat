# omp-webchat — 架构拓扑与铁律

一个本地聊天窗口：`omp` 以只读工具、隔离 profile 运行，前端是四栏（左栏 Tab / 对话 / 按需笔记栏）。

```
index.html   harness：只做接线（事件 → dispatch → render），不含业务逻辑
 ├── kernel.js   平面 A：纯状态核。零 DOM / 零 I/O / 可在 node 里跑完推演
 ├── view.js     平面 B：无状态投影。View = f(state)，只读 state 只写 DOM
 └── io.js       平面 C：唯一允许 I/O 的地方（fetch / localStorage）
server.mjs    HTTP + ACP 网关：REST 路由、笔记文件、模型进程
test/         kernel 的纯函数测试（node --test，无依赖）
```

数据流只有一条：

```
DOM 事件 → dispatch(action) → reduce(state, action) → renderAll(state) → io 副作用
                 ↑ 纯               ↑ 纯                  ↑ 纯            ↑ 仅此处
```

---

## 五条物理铁律

**1. 纯核不得触碰宿主。**
`kernel.js` 里出现 `document`、`window`、`fetch`、`localStorage`、`setTimeout` 中任何一个即为违规。
理由：状态推演必须能在无头 node 下跑完，否则永远无法测试。

**2. 视图不得改状态。**
`view.js` 只允许读 state、写 DOM。任何 `dispatch` 调用都在 `index.html` 的接线层，由事件回调发出。
理由：视图能改状态就回到"谁都能改"的泥潭，单向数据流当场失效。

**3. 一份事实只存一处，派生值一律重算。**
选中笔记只有 `ui.currentNote`，笔记本用 `noteOf(...).nbId` 反查；字数、路径、选中态全是算出来的。
理由：两个可各自更新的副本，迟早不一致——本项目已因此丢过编辑。
禁止为"性能"复制一份，先测再说。

**4. 非法状态不可表示。**
三值用单属性单值（`data-density="comfortable|compact|loose"`），不用两个布尔去拼。
互斥态用 `data-*` 单一属性承载，不用多个 class 组合。
理由：两个布尔产生 4 种组合，其中 1 种是 bug。

**5. 每个 I/O 入口必须幂等。**
写文件前比对内容 / mtime；列表刷新先看内容哈希或"值是否真的变了"才重建。
理由：本项目保存热路径曾每次防抖都重拉整棵树，等于每 800ms 一次无谓往返。

---

## 三个高危坑（已踩过，勿重蹈）

**A. 删除 DOM 元素时必须搜它的 `$("#id")` 绑定。**
残留的 `null.onclick = …` 抛 TypeError，会让 `boot()` 在该行中断——**后面所有初始化静默失效**，表现为某个面板永远空白，且控制台只有一行错。

**B. 同特异性的 CSS 覆盖必须写在基础规则之后。**
媒体查询写在前面会被后写的基础规则盖掉，页面"完全没反应"且不报错。

**C. 拖拽手柄的热区必须在容器内部。**
`left: -3px` 会让 `elementFromPoint` 命中邻居，`pointerdown` 收不到，拖拽彻底无响应。

---

## 工程约定

- **验证只用真跑**：`node test/kernel.test.mjs`；本地接口用 `curl --noproxy '*'`（node fetch 会被代理拦成 502）。
- **重启服务**：`pkill -f "node server.mjs"` 与 `node server.mjs` 必须分两条命令，同一条会失败。
- **ACP 的 system prompt 是进程级的**，按会话变化的上下文（如当前笔记路径）只能随 `session/prompt` 的消息文本走，且不要写进用户可见的 transcript。
- **JSON 未变不重绘**：`localStorage` 读写集中在 `io.js`，读要容忍损坏值（半写入不该拖垮启动）。
- **新增路由**：`server.mjs` 的 `STATIC` 白名单显式列出可下发的文件，不做目录服务。

---

## 改动禁区

- 不要把 `state` 拆回多个模块级 `let`。
- 不要在 `view.js` 里 `import` `io.js`。
- 不要让 `renderAll()` 内部再调用 `dispatch`（会形成渲染环）。
- 不要在 `reduce` 里做 I/O 或读时钟——时间一律由调用方注入（`threadSections(state, now)`）。
