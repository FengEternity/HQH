# HANDOFF

给**新开的 Cursor 对话**用。先读本文件，再读文内链接。不要凭旧聊天记录猜进度。

协作对象：实习生本地开发，mentor 审设计并合分支。仓库：`https://github.com/FengEternity/HQH`。

本文件写到 **2026-10-21**。讲解视频的自动转写和短简介已在短分支上跑通并推送，mentor 准备把它合进 `main`。下一窗口做**已上架讲解的文本向量检索**，不要在简介分支上接着改。

---

## 新会话怎么开

输入带上：`@HANDOFF.md`。做向量检索时再带：

- `docs/superpowers/specs/2026-09-13-unified-search-context-hub-design.md`（第二级文本 RAG，约 §2.2–§2.3）
- `cloudfunctions/catalog/lib/catalogSearch.js`（现网关键词检索）

不要从本文件续写播放页问答 Agent。那个还只是框架。

---

## 仓库现在在哪

本地和远程短分支：**`dev-video-ingest-intro`**，已推送。

最新提交：**`4032338`**  
`feat(video-ingest): 转写和简介改走腾讯云，避免字幕超出片长时整单失败`  
远程范围：`e5904b3..4032338`。

未纳入提交、下一窗口也不要当功能提交：

- `project.config.json`（微信开发者工具抖动）
- 本 `HANDOFF.md`

不要在 `main` 上直接 commit。向量检索从最新 **`dev`** 拉 **`dev-vector-search`**，不要从 `dev-video-ingest-intro` 拉，也不要在合进 `main` 之前把向量检索塞进简介分支。开工前先 `git fetch`，看 mentor 是否已经把 `4032338` 合进 `main`。

---

## 简介这条线：已经怎样

运营上传讲解后，云托管 `video-ingest` 抽 16k 单声道音轨，转写，写一段给 C 端看的短简介，再转码。简介在转码完成前就能出现在编辑页。人不改型号、系列、标签。不自动上架。不自动填 `searchAbstract`、`entities`、`tags`、`modelName`。人工标题和人工简介优先，机器稿放在自动栏。

账号都用小程序云开发那个腾讯云账号，APPID **`1479681315`**。不要再用实习生个人账号 **`1510405474`**。

| 步骤 | 接口 | 密钥 |
| --- | --- | --- |
| 转写 | 录音文件识别 `CreateRecTask` / `DescribeTaskStatus`，引擎 `16k_zh` | 容器自带 `TCB_SECRET_ID` / `TCB_SECRET_KEY` |
| 简介 | TokenHub `hy3`，`POST https://tokenhub.tencentmaas.com/v1/chat/completions`，深度思考关闭 | `TOKENHUB_API_KEY` |

转写或简介失败时任务不失败，退回容器内 whisper 和 Qwen3-4B。只有转写密钥、没有 TokenHub 密钥时，简介由本地 4B 写。后付费保持关闭。不要打开云托管「API Key 设置」，不要加回 `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL`。

已在真片上看到：`tencent asr: ready`、`tencent intro accepted`，编辑页最终是「待核对后上架」。中途曾一直停在「视频处理失败」，原因是腾讯云句子结束时间超出片长，云端拒绝整单回写；字幕会先裁进片长再提交。当时重新上传了 **`catalog` 云函数** 之后，编辑页才变成待核对。下一窗口若动这条链路，镜像和 `catalog` 都要是同一套代码。

封面：编辑页点封面后选一条视频，用缩略图做 16:9 裁剪。选完没反应，曾是 C 盘写不出临时缩略图；代码在选片窗口关掉后再打开裁剪页，没有缩略图时会提示。这个改动留在 `4032338` 里，不要撤回。

### 不要重做的决定

- 不用阿里百炼。不用 `resolveAutoIntro` 当 C 端简介。
- 提示词仍是 `INTRO_SYSTEM_PROMPT`。验收仍是 10–160 字、至少一句。英文术语不因口播里没有原词而拒收；中文术语仍要有标题、品牌或口播依据。
- 不把品牌「司南」放行成「司南导航」。不做「图纸文件」拆分，不做点酷/手部的生成后改写。
- 讲解视频只选一次。封面另选一条视频取缩略图，不要在上传讲解时再选一次。
- 不改 mentor 的 `runQueue.js` 和入库进度页，除非镜像超时逼到那一层。
- 不把 AppSecret、云密钥、`ADMIN_PIN`、TokenHub Key 写入仓库、提交说明或本文件。
- 对外说明用简体中文。提交和源码注释里不写 `DES-*`、`ANAL-*`。
- PowerShell 不能用 `&&`。GitHub 的 `github.com` 有时解析到连不上的地址，`140.82.112.3:443` 能通。不要关闭 SSL 校验，不要信任拦截用的证书。

---

## 下一窗口：向量检索

权威设计在 `docs/superpowers/specs/2026-09-13-unified-search-context-hub-design.md` 的第二级。现网关键词检索在 `cloudfunctions/catalog/lib/catalogSearch.js`，还没有独立的 `search` 云函数，也没有 `search_chunks`。

第一段只做**已上架讲解视频**的文本向量：

- 一条视频一个文本块：标题、简介、标签、品牌、型号；有转写再拼上。不送视频、封面、音频。
- 嵌入模型：TokenHub **`kinfra-text-embedding-0.6b`**，1024 维。地址 `POST https://tokenhub.tencentmaas.com/v1/embeddings`。账号仍是 `1479681315`。不用百炼，不用多模态向量模型。
- 向量存在云数据库 `search_chunks`，查询时内存余弦。先按不超过 500 条做。
- 查询取最相近的 8 条，和关键词命中去重。两路分数不混在一起比大小，不做 RRF。
- 嵌入失败时只出关键词结果，并标明语义检索暂不可用。读库失败返回明确错误，不要装成空库。
- 上架、改文案、下架后要重建或删除对应块。存量已上架视频要能一次性回填。
- 商品、知识库文档、pgvector、独立向量库，这一段不做。

开工前用云开发账号看 TokenHub 向量模型里有没有 `kinfra-text-embedding-0.6b` 的免费额度。有就只领这一款，后付费不要开。额度页面还没确认之前，不要先写嵌入调用。

换模型就要整库重嵌。入库和查询必须用同一个模型。
