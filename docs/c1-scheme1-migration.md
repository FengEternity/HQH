# 方案一接入首页 AI 搜索

这是本地实现说明。还没有部署，也没有拿真实查询打过线上模型。评测成绩 Recall@15 0.854681、Precision@Returned 0.556322、Hit@1 102/108、Hit@10 106/108 只用于对照冻结记录，不是线上效果。

## 分支

工作区：`F:\HQHagent\HQH-dev-c1-search`  
分支：`dev-c1-scheme1`，从本地 `origin/dev` 的 `c5343e4` 迁出。

远程 `dev` 和 `main` 已通过本机代理重新拉取，两端都停在 `c5343e4`（2026-11-06）。这个提交点已经包含首页 AI 搜索、向量召回和主动召回。`dev-vector-search` 相对它没有额外提交。评测目录和 `dev-rag-eval` 上未提交的目录索引改动没有带进来。

## 调用链

首页 AI 模式调用 `agent({ action: 'videoSearch', query, runId })`。`handleVideoSearch` 做内容安全检查，并行取得两件事：

1. `search` 的 `profile: 'scheme1'`。只在这条请求上使用阈值 `0.5180921763704607`、余弦 `>=` 阈值、最多 30 条。返回带名次的 `keywordLane` 和 `vectorLane`。`vectorLane` 保留与关键词重复的视频。其他搜索入口仍用 0.678 和最多 8 条。
2. 原有主动召回循环，预算仍是 20 秒、最多 3 次工具调用，轮次上限与评测一样是最多调用次数加 4。结构化 `tool_calls` 优先执行。没有结构化调用时，才解析 hy3 正文里的 `<tool_call>`。同一轮里第 4 个及以后的工具词不执行，交给下一轮的工具响应是 `{ budget_exhausted: true, executed: false, cards: [], message: "工具调用次数已达上限，这次调用没有执行。" }`。真正执行后没有命中时，响应仍是 `{ cards: [] }`，不带 `executed` 或 `budget_exhausted`。只有标记残片、解析不出可执行调用时，提醒一次；再出现残片记为 `TOOL_ERROR`。最终名单先看 `{` 是否出现在 `[` 之前：`{"ids":["v1"]}` 是对象，记为 `FINAL_FORMAT`，不是合法数组。合法 JSON 数组且每个 id 都来自本轮工具卡片时，这些 id 才进入候选池。合法 `[]` 保持为空，原因 `OK_EMPTY`。未出现过的 id 整单拒绝，原因 `INVALID_IDS`。超时、格式失败或任何没有合法名单的情况，`acceptedIds` 和 `proposedIds` 都是空数组。已经见过的卡片留在追踪用的 `cardById` 里，不进入主动召回名单。

三路按视频 id 去重。候选池为空则直接返回，不调用 C1。否则按视频 id 排序，用打包在 `agent` 内的冻结 Prompt（SHA-256 `459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538`）构造输入。生产客户端发送 `hy3`、`temperature: 0`、`thinking: { type: 'disabled' }` 和结构化评级，且这次请求不自动重试。评级必须完整、唯一、都属于本次候选池、等级合法。同级保持输入顺序。展示取排序后的前 15 条。

普通关键词搜索仍走 `search({ mode: 'keyword' })`，不进入这条链路。

首页不再在 agent 失败时改调 `search(mode: 'ai')`。那样会把旧的关键词加语义合并显示成 AI 结果。现在失败只提示重试。

## 与正式方案一致的部分

- 三路候选，向量阈值和 Top-30，并列时余弦降序、发布时间降序、视频 id 升序。
- 合法确认名单才进入主动召回；失败不带未确认卡片。
- C1 输入字段顺序是 `id`、`title`、`brand`、`model`、`tags`、`intro`。简介用视频的 `intro`，不用检索摘要。
- 请求哈希的算法和参数与评测 `inputSha` 相同。同一段 Prompt 和同一份候选文本得到相同哈希。
- 展示窗口 15 条。

## 产品侧降级

这不是 C1 成功路径。云函数总时限 60 秒。C1 可用时间是总时限减去已经花掉的时间和 3 秒余量；可用时间少于 4 秒就不发起 C1。C1 超时、返回无法解析，或内容安全拒绝时，也不再请求模型。

降级结果是当前合法候选的 RRF 前 15。关键词和向量按各自名次计分；只有已确认的主动召回名单才作为第三路。返回里的 `ranking` 为 `rrf`，`degrade` 写明原因，并写入云函数日志。卡片字段与成功结果相同。

## 已在本地验证的入口行为

`handleVideoSearch` 用模拟的检索、工具和模型调用跑过，没有连接云端，也没有请求真实模型。三条路径的结果：

| 路径 | `ranking` | `degrade` | `items` | 模型调用 |
| --- | --- | --- | --- | --- |
| C1 成功 | `c1` | 空 | 首位是评级为直接相关的 `kw`，已确认的 `seen-card` 在名单内，不超过 15 条 | 主动召回 2 次，C1 1 次 |
| 主动召回在见到卡片后超时 | `c1` | 空 | 只含关键词路和向量路，不含 `seen-card` | 主动召回 2 次，C1 1 次 |
| C1 自身超时 | `rrf` | `TIMEOUT` | 合法候选 RRF 的前 15 条，含已确认卡片 | 主动召回 2 次，C1 1 次 |

同一组最终名单文本已对照评测的 `parseRecallIds` 和 `classifyFinalArray`：`["v1"]`、`[]`、`{"ids":["v1"]}`、`["missing"]`、非名单文本、数组前有说明文字。两边判定一致，对象包着的数组被拒绝。结构化工具调用、hy3 正文工具标记、合法数组、合法 `[]`、未出现的 id、超时和格式失败，由产品循环用相同输入各跑一遍；失败时已见过的卡片不进入主动召回名单。

普通关键词搜索回归仍在：`searchIndex.test.js` 确认关键词模式只留关键词命中；首页测试确认关键词请求是 `{ scene: 'video', mode: 'keyword', query: 'iRTK5' }`。

## 离线回放能核对到哪一步

随测试提交的脱敏样例在 `cloudfunctions/agent/lib/fixtures/scheme1-replay.json`。它覆盖关键词、向量、主动召回三路，预期候选集合是 `v-keyword`、`v-llm`、`v-shared`、`v-vector`。有评级的一条按直接相关、高度相关、部分相关、不相关排成 `v-llm`、`v-shared`、`v-keyword`、`v-vector`。

样例里另有一条 `ratingsAvailable: false` 的历史形状。对这种记录只能核对三件事：候选集合与保存的名单一致，保存的顺序是该集合的一个排列，展示不超过 15 条。不能核对等级，也不能据此重放 C1 排序。Q073、Q101、Q112 属于这一类：复用记录没有保存标题和简介，不能重算那一次的输入哈希。大型评测文件仍留在评测仓库。测试不再读取旁边名为 `HQH` 的目录。

## 测试

在 `F:\HQHagent\HQH-dev-c1-search` 执行：

`node --test cloudfunctions/agent/lib/c1Scheme1.test.js cloudfunctions/agent/lib/c1Scheme1.replay.test.js cloudfunctions/agent/lib/videoSearch.entry.test.js cloudfunctions/agent/lib/videoSearchLane.test.js cloudfunctions/search/lib/scheme1Lane.test.js cloudfunctions/search/lib/hybridSearch.test.js cloudfunctions/search/lib/findVideos.test.js cloudfunctions/search/lib/searchIndex.test.js miniprogram/pages/index/index.test.js miniprogram/pages/index/searchNotice.test.js`

77 项通过，0 项失败。新增用例让模型同轮发出 4 个工具词，只执行前 3 个；第 4 份工具响应带 `executed: false` 和 `budget_exhausted: true`，已执行但零卡片的响应仍是 `{ cards: [] }`。没有重跑 120 条质量评测。

`cloudfunctions/agent/lib/*.test.js` 与 `cloudfunctions/search/lib/*.test.js` 一起跑时，120 项通过，1 项失败。失败的是 `writeVideoIntro.test.js`：本地没有 `pinyin-pro`，模块加载失败。它不调用这次的搜索入口。

这些测试不是线上端到端验证。

## 仍要在云环境核实

- 真实 `wx-server-sdk` 进程里的内容安全检查。被拒绝的查询不能再发给主动召回或 C1。
- `search` 对已发布视频的 Embedding、0.5180921763704607 阈值和 Top-30，以及封面临时链接。
- 真实 hy3 主动召回和 C1 评级，包括剩余时间不足时跳过 C1。
- 首页在真实 agent 成功、失败和超时时的卡片、进度和错误提示。

本轮没有部署，没有写云数据库，也没有调用真实模型。

## 待确认的测试环境联调

本轮不部署。确认后再做，顺序仍是 `search` → `agent` → 首页体验版。

- 目标环境：小程序 `wxfbc102f9a77567b3` 已经绑定的云开发环境。只上传体验版，不提交正式版，不改云数据库。环境 ID 用云端已有的 `TCB_ENV_ID`，不写入仓库。
- 部署包：`cloudfunctions/search`、`cloudfunctions/agent`，以及含首页改动的小程序体验版。关键词搜索不依赖新的 agent 包。
- 验证查询：
  1. 关键词 `iRTK5`。请求仍是 `{ scene: 'video', mode: 'keyword' }`，结果不出现 `ranking: 'c1'`。
  2. AI 搜索「怎么采集地块边界？」。看返回的 `items`、`ranking` 和 `degrade`。成功时应为 `ranking: 'c1'`、`degrade` 为空，卡片可打开。冻结记录里这条的首条是面测量教程，线上结果不必与那次名单相同。
  3. AI 搜索「移动站网络差分服务账号如何配置」。冻结记录里这条候选为空。用来看空结果是否仍是可理解的页面，而不是旧的两路合并。线上库若已有对应视频，出现结果也算通过。
- 回滚：按相反顺序退回当前已发布的 `c5343e4`。先重新上传该提交的体验版，再部署该提交的 `agent`，最后部署该提交的 `search`。没有数据库迁移，不需要回滚数据。若只部署了 `search`，旧 agent 不会带 `profile: 'scheme1'`，可以只把 `search` 部署回 `c5343e4`。

不需要改云数据库。确认前不要把这次改动当成已经上线。
