# 讲解栏混合搜索

状态：讨论稿，2026-10-21。Mentor 审过再写代码。  
实现分支：从最新 `dev` 迁出 `dev-vector-search`。不要写在 `dev-video-ingest-intro` 上，不要在 `main` 上直接改。

对照：

- `docs/superpowers/specs/2026-09-13-unified-search-context-hub-design.md` §2.2–§2.3、§3、§5（第二级与播放页边界）
- 远程 `dev` 上已落地的 `cloudfunctions/search`（关键词）
- 2026-09-09 会议：搜索分三级；底层一套，对人是搜索框，对 Agent 是 tool

**这一份只覆盖讲解搜索框的混合检索，以及以后播放页问答要复用的那条缝。** 不实现 pi-agent，不改播放页问答的产品边界。

开工闸门：用云开发账号 `1479681315` 确认 TokenHub 上 `kinfra-text-embedding-0.6b` 有免费额度，并确认该模型单次输入上限。额度页没确认之前，不写嵌入调用、不部署带密钥的 `search`。后付费保持关闭。只领这一款向量模型。

---

## 1. 要做成什么样

讲解栏搜索框仍调用云函数 `search({ scene: 'video', query })`。一次请求里两路都跑：

1. **关键词路保持现网算法**，专门接型号、品牌、标题里的原词。
2. **向量路**接自然语言。用户没打出片里的原词时，仍能靠意思找到已上架讲解。

两路命中合成一个 `items` 列表，搜索框照旧画格子。搜索框不生成答案，不进 pi-agent。

播放页问答以后复用同一套块、同一个嵌入模型和同一个 `search`，不另做向量库。本分支不接 `agent`。

---

## 2. 搜索模块内部

搜索栏只做查询。上架和改文案另走建索引。两条链路都在云函数 `search` 里，查询时关键词和向量并行，合并后把列表交回搜索栏。建索引不参与当次搜索排序。切词、余弦、降级和字段见 §5 起。
内部框架流程如图：

![搜索模块内部框架流程](2026-10-21-hybrid-search-internal-flow.jpg)

其中，向量模型使用腾讯云的文本向量模型：Kinfra-Text-Embedding-0.6b/Kinfra-Text-Embedding-4b
【赠100万tokens】
（此处不建议接入多模态向量模型，考虑到成本、延迟等方面，详情于会议讨论）

---

## 3. 搜索栏外部接口

调用方是讲解页。云函数名 `search`。身份只用云函数里的微信上下文，客户端  不要传 openid。搜索栏不传 `action`、`ticket`、`videoId`。

### 3.1 入参

| 字段 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `scene` | 是 | string | 讲解栏固定传 `video`。`product` 仍返回空的关键词列表，不跑向量。其它取值返回 `BAD_INPUT`，不检索 |
| `query` | 是 | string | 搜索框原文。空白则不检索 |
| `limit` | 否 | number | 合并之后再截断。不传则返回全部关键词命中，再接上最多 8 条向量独有命中 |
| `offset` | 否 | number | 从合并后的列表跳过的条数，缺省为 0 |

### 3.2 出参

成功时 `ok` 为 `true`。`related` 恒为 `[]`。响应里没有块正文、向量数组和 `passages`。非空白的 `scene=video` 查询会带上覆盖数字和两路条数，搜索栏不展示这些数字。

| 字段 | 类型 | 何时出现 | 说明 |
| --- | --- | --- | --- |
| `ok` | boolean | 总是 | `true` 表示本次请求已给出确定结果，包含「没有命中」 |
| `scene` | string | `ok: true` | 回传 `video` |
| `mode` | string | `ok: true` | `merged`：嵌入成功，且本次用上了已有的块。`keyword`：向量路按 §9 降级，列表只来自关键词 |
| `items` | array | `ok: true` | 讲解卡片，字段见下一张表 |
| `related` | array | `ok: true` | 恒为 `[]` |
| `vector.published` | number | 非空白的 `scene=video` 且 `ok: true` | 本次读到的已上架视频条数 |
| `vector.expected` | number | 同上 | 其中正文非空、本来应该有块的条数。空文案的片子不算缺块 |
| `vector.indexed` | number | 同上 | 这些已上架视频里，有可用块的条数。可用指 `status` 为 `ready`、`contentHash` 与当前文案一致、维度 1024 且模型名一致 |
| `lanes.keyword` | number | 同上 | 合并前的关键词命中条数，不受 `limit` / `offset` 影响 |
| `lanes.vector` | number | 同上 | 合并前交进合并的向量命中条数。低于余弦门槛的不算，也不受分页影响 |
| `degraded` | string[] | 向量路不可用，或未覆盖全部该有块的片子 | `['embedding']`：语义检索暂不可用。`['coverage']`：已有的块仍参与合并，但没有覆盖全部 |
| `emptyReason` | string | `degraded` 含 `embedding` 且 `items` 为空 | `semantic_unavailable` |
| `code` | string | `ok: false` | 见 §3.4 |
| `message` | string | `ok: false` | 给人看的短错误 |

`items` 里每一项：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | string | 恒为 `video` |
| `id` | string | `videos._id`。讲解页把它当作现有格子的 `_id` |
| `title` | string | 标题 |
| `coverFileId` | string | 封面 fileId，可为空 |
| `posterUrl` | string | 封面临时链接。换链失败时为空串，格子仍在 |
| `summary` | string | 简介；没有简介时用 `searchAbstract` |
| `brandName` | string | 品牌名 |
| `brandId` | string | 品牌 id。讲解页继续用它做品牌筛选 |
| `modelName` | string | 型号 |
| `tags` | string[] | 标签 |
| `score` | number | 仅关键词命中有，取值为 3、2 或 1。只被向量命中的条目没有这个字段 |

### 3.3 搜索栏怎么用这份响应

| 响应 | 搜索栏 |
| --- | --- |
| 尚未提交 | 沿用现在的品牌货架，不请求 |
| 提交后、返回前 | 列表区 loading，禁止重复提交 |
| `ok: true`，`mode: merged`，无 `degraded`，`items` 非空 | 画格子，不加说明 |
| `ok: true`，`mode: merged`，无 `degraded`，`items` 为空 | 现网文案：没有找到相关视频 |
| `ok: true`，`degraded` 含 `coverage` | 无论有没有格子，都写「语义检索未覆盖全部讲解，结果可能不全」。已有块带来的格子仍显示 |
| `ok: true`，`degraded` 含 `embedding`，`items` 非空 | 格子上方一行：「语义检索暂不可用，以下为关键词结果」 |
| `ok: true`，`emptyReason: semantic_unavailable` | 「语义检索暂不可用」，保留 query，可再搜一次 |
| `ok: true`，query 为空白 | 不发请求；讲解页自己回到品牌货架 |
| `ok: false` | 失败提示加可重试，保留 query。不画成没有找到 |
| 用户又点了某个品牌 | 仍用同一次返回的 `items`，按 `brandId` 在客户端过滤 |

点击格子进入现有播放页，参数用 `id`。

### 3.4 失败码

| `code` | 含义 | 搜索栏 |
| --- | --- | --- |
| `BAD_INPUT` | `scene` 缺失或不是 `video` / `product` | 失败提示 |
| `FAIL` | 读 `videos`、`synonyms`、`search_chunks` 超时或抛错；或其它未分类失败 | 失败提示。读库失败不能显示成空库 |

嵌入接口失败不是这张表里的错误。那种情况 `ok` 仍为 `true`，用 `degraded` 表示。

---

## 4. 本期范围

做：

- 已上架讲解视频，一条视频一个文本块
- 块存在云数据库 `search_chunks`，带状态、内容哈希、失败原因和尝试次数；查询时内存余弦
- 向量路最多 8 条，且余弦必须达到上线前测出的门槛；只用与当前文案哈希一致的块
- 与关键词结果去重后返回列表
- 上架、改文案、下架、删除后重建或删除对应块；文案已变而重建未完成时，旧向量不再参与查询
- 存量回填和品牌改名走可续跑的索引任务，按批处理并记下游标
- 嵌入失败或一块可用向量都没有时，仍返回关键词结果，并标明语义检索暂不可用
- 只建成一部分时仍合并已有块，并标明语义检索未覆盖全部讲解

不做：

- 改关键词的切词、AND、加权
- 商品、知识库文档、`scene=product` 的真实检索
- 多模态、视频、封面、音频送去嵌入
- RRF，或把关键词名次和余弦分比大小
- pgvector、独立向量库
- 播放页 / 客服的对话循环、抽帧、转人工
- 搜索框闲聊

换嵌入模型就要整库重嵌。入库和查询用同一个模型名。库里模型名对不上的块，查询时跳过。

---

## 5. 关键词路：原样保留

权威实现是远程 `dev` 的 `cloudfunctions/search/lib/keywordSearch.js`（与 `catalog/lib/catalogSearch.js` 同算法）。`search` 禁止 `require` `catalog` 目录。

现网行为本分支不改：

- `normalize`：小写、空白收成一个空格、去首尾空白
- `synonyms`：别名按长度从长到短替换成规范词，再按空格切成 `tokens`
- 命中：每个 token 都是 `searchBlob` 的子串；`status` 必须是 `published`
- 排序：标题含整句或标题含全部 token 为 3 档；品牌或型号含任一 token 为 2 档；其余命中为 1 档；同档按 `publishedAt` 新的在前
- `scene=product` 仍返回空列表；`scene` 不是 `video` 或 `product` 仍是 `BAD_INPUT`
- 空白 query：`ok: true`，`items: []`，不报错
- `items` 形状不变：`type`、`id`、`title`、`coverFileId`、`summary`、`brandName`、`brandId`、`modelName`、`tags`，关键词命中可带 `score`（即上面的 1/2/3 档）

`searchBlob` 仍由保存视频时写入，字段仍是标题、简介、`searchAbstract`、口播、分段转写、品牌、型号、标签、`entities`。向量块不替代 `searchBlob`。

关键词读 `videos` 失败（超时或抛错，不是 0 条）：整单 `ok: false`，界面保持现在的失败提示，不能画成「没有找到」。

---

## 6. 向量块里写什么

一条已上架视频对应 `search_chunks` 里的一条。正文按这个顺序拼接，空字段跳过：

1. 标题
2. 简介（库里的 `intro`，人工稿优先的那一版）
3. 标签
4. 品牌名
5. 型号
6. 转写：有 `transcript` 用它；否则用 `transcriptSegments` 的文本接起来

`searchAbstract` 和 `entities` 继续只进关键词的 `searchBlob`。视频文件、封面、音频、fileId、OPENID 不进块，也不发给嵌入接口。

块正文保留原文，不做关键词那套小写化。查询侧会做同义词替换，见 §8。

拼完是空串：不建块。草稿不上架：不建块。

转写可能很长。确认模型单次输入上限之后，只从转写尾部截断，标题到型号留全。截断后仍超限：不写 `embedding`，`status` 记为 `failed`，`error` 为 `input_too_long`。关键词路不受影响。本期不把一条视频切成多块。

每条尝试过的已上架视频都留一行，包括失败、过期和跳过。同一 `sourceType + sourceId` 只有一行。

`contentHash` 是标题、简介、标签、品牌名、型号、转写按本节拼接规则算出的稳定哈希，用的是截断前的源字段。源文一变，哈希就变。查询时用当前视频重算，只接受 `status` 为 `ready` 且哈希一致的块。

文案变化时先把已有行标成 `stale`，再去嵌入。成功才写回 `ready` 和新的哈希、正文、向量。失败则标成 `failed`，不留下可用的旧向量。写入前再读一次视频；当前哈希和这次任务开始时的哈希不一致，就放弃这次写入，避免后完成的旧任务盖掉新版本。

| 字段 | 含义 |
| --- | --- |
| `sourceType` | 本期恒为 `video` |
| `sourceId` | `videos._id` |
| `status` | `ready`：向量对应当前文案。`stale`：文案已变，旧向量停用。`failed`：本该嵌入但没写成。`skipped`：正文为空，不嵌入 |
| `contentHash` | 这次准备嵌入的源字段哈希。`ready` 时必须等于当前文案的哈希 |
| `error` | 短代码，不写正文。`ready` 时为空。见下方 |
| `attempts` | 实际发起嵌入的次数。已是 `ready` 且哈希、模型都没变时，再次遇到不加次数、也不再嵌入 |
| `text` | 仅 `ready` 时有，是实际拿去嵌入的正文（含截断后的结果）。它可能短于完整转写 |
| `embedding` | 仅 `ready` 时有，1024 维数组 |
| `embeddingModel` | 仅 `ready` 时有，`kinfra-text-embedding-0.6b` |
| `updatedAt` | 这一行最后一次尝试的时间 |

`error` 只用这些代码：`embed_timeout`、`embed_failed`、`bad_dimension`、`input_too_long`、`empty_text`。`empty_text` 只出现在 `skipped`。`embed_timeout` 和 `embed_failed` 在同一次尝试里最多再试 2 次。`bad_dimension` 和 `input_too_long` 不再自动试。

`search_chunks` 仅云函数可读写。C 端搜索响应不带 `text`、`embedding`、`status`、`error`、`attempts`、`contentHash`。运营看索引任务或单条重建的返回。

查询时没有对应行、状态不是 `ready`、或哈希与当前文案不一致的正文非空视频，计入 `expected`，不计入 `indexed`，其向量不参与余弦。因此重建失败或只建成一部分会走 §9 的 `coverage`；一块可用向量都没有时走 `embedding` 降级。关键词仍用保存视频时写好的 `searchBlob`。

---

## 7. 何时重建、何时删除

嵌入密钥只放在云函数 `search` 的环境变量里，沿用已有的 `TOKENHUB_API_KEY`。模型名写死为 `kinfra-text-embedding-0.6b`。地址：

`POST https://tokenhub.tencentmaas.com/v1/embeddings`

请求体按 OpenAI embeddings 兼容格式，`input` 为块正文或查询句。返回向量长度不是 1024 视为这次嵌入失败。应用日志不记正文、查询句、密钥。

`catalog` 在视频已写好之后，带运营票调用 `search` 做索引。票的校验复制到 `search`，两处都读 `ADMIN_PIN`，`search` 不引用 `catalog` 的文件。C 端请求不能带重建动作。

| 视频已发生的变化 | 索引 |
| --- | --- |
| 上架，或已上架视频改了标题、简介、标签、品牌、型号、转写 | 先把已有块标为 `stale`，再按当前字段重建这一条 |
| 品牌改名（现网会刷新该品牌下视频的 `brandName` 和 `searchBlob`） | 这些已上架视频的块先标 `stale`，再进入一个可续跑的批量任务 |
| 下架、删除 | 删除该条块 |
| 只改封面、播放文件，文案没变 | 不动块 |
| 草稿上的转写或简介写完，人还没上架 | 不动块；上架时再按当时字段建块 |

重建失败不回滚上架或保存。失败后该行不是 `ready`，旧向量不参与查询，搜索仍走关键词。查询时若已上架视频多于 0 而可用块为 0，按 §9 标明语义检索暂不可用。可用块多于 0、但少于正文非空的已上架视频时，哈希一致的块仍参与合并，并标明未覆盖全部。下架删块若失败，查询仍用本次读到的已上架 `videos` 过滤，下架片不能只靠旧向量出现。

单条重建仍是一次调用处理一条，返回该行的 `status`、`error`、`attempts`、`contentHash`、`updatedAt`。

回填和品牌改名不在一次云函数调用里嵌完全部。运营票创建一个索引任务，每次调用只处理固定的一小批，批大小按云函数时限在实现时定死，保证这一次调用能返回。没有新的管理端页面。任务进行时搜索框保持可用。集合 `search_index_tasks` 仅云函数可读写。

| 字段 | 含义 |
| --- | --- |
| `taskId` | 任务 id |
| `taskType` | `backfill`、`brandRename` 或 `rebuild` |
| `cursor` | 下一次从哪一条继续 |
| `total` | 这次任务要处理的条数 |
| `successCount` / `failedCount` / `skippedCount` | 本任务里已计入的条数 |
| `status` | `pending`、`running`、`partial`、`completed`、`failed` |
| `lastError` | 最近一次批次的短错误，不写正文 |
| `updatedAt` | 任务最后一次推进的时间 |

同一次任务按 `sourceId` 只计一次数。重复执行同一批时，已经是 `ready` 且哈希未变的片子跳过，不重复嵌入，也不重复加计数。后完成的旧版本写入按 §6 放弃。任务中断后用同一个 `taskId` 接着 `cursor` 跑。人可以再开一轮，只处理仍是 `failed` 或 `stale` 的片子。

每推进一批，返回 `taskId`、`status`、`cursor`、三个计数，以及本批失败的 `{ id, error }`。`status` 为 `completed` 时另外给出整次任务的 `ready`、`failed`、`skipped`。

条数按不超过 500 块设计。云数据库分页读，读完或到 500 为止。已上架视频超过 500 条时，本请求不做向量路，关键词照常返回，并标明语义检索暂不可用。不取「先读到的 500 条」冒充全库。超过该闸门再单独立项迁出内存余弦，本期不用 pgvector。

---

## 8. 查询时两路怎么跑

用户点搜索后，`scene=video` 且 query 非空白：

```mermaid
flowchart TB
  Q[query]
  Clean[同义词替换后的整句]
  L1[关键词 AND 与现网排序]
  Emb[同一模型嵌入整句]
  Chunks[分页读 search_chunks]
  Cos[与已上架视频求交后，取达到门槛的最近 8 条]
  Merge[去重合并]
  Q --> Clean
  Clean --> L1
  Clean --> Emb
  Emb --> Cos
  Chunks --> Cos
  L1 --> Merge
  Cos --> Merge
```

向量路用的查询句：先做和关键词相同的 `normalize` 与同义词替换，保留成一整句，不再按空格拆开做 AND。这样 `hi-target` 一类别名会变成规范词后再嵌入。关键词路仍用拆开的 tokens，算法不变。

余弦：

`dot(a, b) / (|a| |b|)`

只对 `status` 为 `ready` 且 `contentHash` 与当前文案一致的块计算余弦。`stale`、`failed`、哈希过期、零向量、维度不是 1024、模型名不一致的块不参与，也不算进 `indexed`。在已上架视频里求交后，丢掉低于门槛的块，再取余弦最高的最多 8 条。一个都没过门槛时，`lanes.vector` 为 0，不往列表后面补片子。并列时 `publishedAt` 新的在前，再按 `sourceId` 固定次序。余弦分只在云函数内部排序，不放进 `items`。

门槛是上线前写死的一个常数，放在 `search` 云函数的配置里，不发给客户端。用当时已上架的片子做一小批「该中 / 不该中」的查询来定这个数。数没定之前，查询不启用向量路，按嵌入不可用降级，只出关键词。

已上架集合与关键词路同一次 `videos` 读取（现网 `limit` 1000、`status=published`）。不在这批结果里的块丢掉。

---

## 9. 合并

同一 `type + id` 只留一条。两路分数不放在一起比，不做 RRF。

顺序：

1. 关键词命中保持现网顺序（档位，再 `publishedAt`）。两路都命中的片子留在这个位置，不因为余弦更高而前移。
2. 只被向量命中、且余弦达到门槛的片子接在关键词结果后面，彼此按余弦从高到低，最多 8 条。没过门槛的不进入这一段。
3. 再按请求里的 `limit` / `offset` 截断。客户端现在不传 `limit`，因此列表是全部关键词命中，再接上这些向量独有命中。

只被向量命中的条目不写 `score`，避免把余弦伪装成关键词档位。

`vector` 与 `lanes` 的含义见 §3.2，搜索栏文案见 §3.3。云函数按下表从上到下填写 `mode` 和 `degraded`，先碰到的一档生效。`degraded` 不会同时包含 `embedding` 和 `coverage`。

| 情况 | `mode` | 额外字段 |
| --- | --- | --- |
| 空白 query | `keyword` | `items: []`，不带 `vector` / `lanes`，不标降级 |
| `published` 为 0 | `keyword` | `items: []`，不标降级。库里没有已上架讲解 |
| 嵌入超时、嵌入报错、向量维度不对 | `keyword` | `degraded: ['embedding']`，`lanes.vector` 为 0 |
| `published` 大于 500 | `keyword` | `degraded: ['embedding']`，`lanes.vector` 为 0。本请求不做向量路，不拿先读到的块冒充全库 |
| `published` 大于 0 且 `indexed` 为 0 | `keyword` | `degraded: ['embedding']`，`lanes.vector` 为 0 |
| 嵌入成功，且 `0 < indexed < expected` | `merged` | `degraded: ['coverage']`。已有块仍按本节顺序合并 |
| 嵌入成功，且 `indexed` 等于 `expected`，`published` 不超过 500 | `merged` | 无 `degraded` |

`indexed` 为 0 且 `published` 大于 0 时，即使 `expected` 也是 0，也走 `embedding` 降级：这些片子没有可供语义检索的正文。

---

## 10. 留给播放页问答的复用方式

播放页现在的发送按钮只提示「本片问答即将开放」。本分支保持这样。

以后问答要接 pi-agent 时，检索不再写第二套。模型不连 TokenHub，也不直接读 `videos` 或 `search_chunks`。

- **找一批讲解**（客服场景，或 Agent 需要列表）：tool 调用同一个 `search({ scene: 'video', query })`。入出参与搜索框相同，因此拿到的就是混合结果。播放页小程序不直接调 `search` 来回答问题。
- **回答当前这一集**：只读工具从 `videos` 读取这一条已上架视频的标题、简介、标签、品牌、型号和转写，经 `video_doc` 投影交给模型。转写按播放页问答自己的需要读取，不使用 `search_chunks.text`。搜索块只为判断是否相关，超长时会截断，不能当作完整口播。
- 问到别的型号、别的视频：仍请用户回讲解搜索或打开那一集。播放页不跑全库混合搜索，不把其它片子的转写放进上下文。要放宽这一条，需要另改 09-13 的播放页边界，不在本方案里改。

因此本方案把「块的正文、嵌入、余弦、合并、`search` 入出参」收成 `search` 云函数里的函数。问答分支调用 `search` 找片，调用当前视频的只读工具答这一集，不复制一套向量库。

---

## 11. 验收

关键词样本保持现网结果与顺序，包含：型号全词、标题短语、品牌别名经 `synonyms` 替换后命中、草稿和下架不出现、空 query 不报错。

另备一条已上架讲解，且当时 `indexed` 等于 `expected`：查询句里没有标题和口播中的连续原词，但语义上对得上该片，`lanes.keyword` 为 0，`lanes.vector` 大于 0，该片在 `items` 里，`mode=merged`，无 `degraded`。

另备一条和库里讲解都不相关的查询，且覆盖完整：`lanes.vector` 为 0，列表里不出现仅因「最接近」而补上的片子。关键词也为 0 时，文案是「没有找到相关视频」，不是语义检索暂不可用。

同一片被两路同时命中时只出现一次，位置与只跑关键词时一致。

嵌入失败：有关键词命中时列表仍在，`degraded` 为 `['embedding']`，`lanes.vector` 为 0；关键词也为 0 时文案是语义检索暂不可用。

部分建成：`published` 大于 0、`0 < indexed < expected` 时，`mode` 为 `merged`，`degraded` 为 `['coverage']`，已有块对应的片子仍可出现；文案是未覆盖全部讲解。`published` 大于 500 时不做向量路，`degraded` 为 `['embedding']`。

读库失败：`ok: false`，界面不是空列表。

下架后该片不再出现在任一路线，对应的 `search_chunks` 行删除。改简介并重建成功后，新简介能影响下一次向量结果。

改简介后重建失败：该行不是 `ready`，或 `contentHash` 与新文案不一致。向量路不返回按旧简介嵌入的结果。关键词仍可命中新的 `searchBlob`。后完成的旧任务不得把新的 `ready` 行盖回旧哈希。

嵌入失败或超长截断后仍超限：该行 `status` 为 `failed`，`error` 为对应代码，`attempts` 增加，没有可参与查询的 `embedding`。`input_too_long` 与 `bad_dimension` 不自动再试；`embed_timeout` 与 `embed_failed` 同一次尝试最多再试 2 次。正文为空：`status` 为 `skipped`。

索引任务中断后，用同一个 `taskId` 从 `cursor` 继续。已计入的片子不重复计数，哈希未变的 `ready` 行不重复嵌入。

单测覆盖合并顺序、达到门槛的最多 8 条、低于门槛不进合并、截断、哈希不一致不参与余弦、旧任务放弃写入、`indexed` / `expected` 分档，以及 `embedding` 与 `coverage` 两种降级。用假向量和假门槛，不访问 TokenHub。

---

## 12. 实现时落点

代码从最新 `dev` 的 `cloudfunctions/search` 往下加，关键词文件的打分函数保持不动。

预计改动：

- `cloudfunctions/search/lib/`：块正文、内容哈希、带门槛的余弦取前 8、合并、嵌入响应校验、索引状态（纯函数）
- `cloudfunctions/search/index.js`：查询时只使用哈希一致的 `ready` 块；运营票下的单条重建，以及带回游标的索引任务
- `cloudfunctions/catalog`：上架、改文案、下架、删除后标 `stale` 并重建该条；品牌改名后标 `stale` 并创建批量任务，不在一次调用里嵌完全部
- 讲解搜索框：识别 `degraded` / `emptyReason`，补覆盖不全或语义暂不可用的说明。`vector` 与 `lanes` 不画出来

`catalog.search` 仍不是 C 端入口。讲解框继续调云函数 `search`。

---

## 13. 提出待确认问题
上线前实际测试确认的“雷区”：
1. 阈值的标定：“Mentor，我在 §8 留了余弦门槛的定义。这个门槛没敢在文档里写死，我们需要在联调阶段，用真实数据跑一批 Query 来测出一个合适的常数。定高了会漏召回，定低了会出无关结果。”
2. 转写截断的 Token 上限：“文档里写了要截断转写。等 TokenHub 额度下来，我需要先测一下 kinfra-text-embedding-0.6b 的单次输入上限。截断策略按尾部截断，标题到型号留全，保证关键信息不丢。”
3. 云函数内存与性能：“500 条内存余弦是我们现阶段的妥协。上线后如果视频突破 500 条，系统会自动降级为纯关键词。如果业务增长快，下半年可能需要单独立项迁移到 pgvector。”