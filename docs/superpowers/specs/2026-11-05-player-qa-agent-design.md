# 讲解页问答 Agent

日期：2026-11-05  
状态：设计稿。本文不改代码。  
载体：云函数 `agent`，播放页只渲染。  
运行时：`@earendil-works/pi-agent-core` 负责一轮里的模型循环、工具执行和取消。

本文落实 `docs/superpowers/specs/2026-09-09-survey-instrument-ai-native-mall-design.md` 里的播放页文档问答。和那份总规格的差别写在本文：播放页不把 `search` 注册成工具；模型通道用云开发已开通的生文模型，不在问答云函数里另存一把模型密钥。客服只规定如何共用同一个 Agent，本期不改 `ticketing` 的状态机。

## 1. 结论

一次播放页提问先过门禁。门禁不通过就不创建 Agent。通过之后，每次发送新建一个 `Agent`，问完即丢弃。

`Agent` 通过 `streamFn` 向模型要下一步。`streamFn` 只把模型的文字或工具调用交回来，不执行工具。模型要查资料时，由 `Agent` 执行 `lookup_current_video_doc`，再决定要不要再问一次。

播放页这份 profile 只有这一个工具。客服以后用同一个构造方式，换成另一份 profile 和另一张消息表。

## 2. 范围

本期要做成：

- 播放页下方可针对当前已上架讲解提问，并可查看本片历史。
- 只回答当前片子的文档字段和它关联的上架商品。
- 小程序不跑循环，不提交系统提示、工具名单、openid 或模型名。
- 一轮工具最多 5 次，单次工具 5 秒，整轮 20 秒。超时可以重试，用户那句话留在会话里。
- 调用过程在回答落库之后上报。上报失败不撤回回答。

本期不做：

- 把客服消息接进 `ticketing`。本文只定客服共用循环时的边界。
- 播放页上的全库搜索、订单、转人工，以及「去客服问」按钮。
- 搜索框进入 Agent。搜索框继续只调 `search`。
- 按播放进度切章节、抽帧、把转写整库注入提示词。
- `pi-coding-agent`，以及文件系统、shell、数据库句柄、任意网址。
- 小程序里的流式输出。整轮结束后一次返回消息列表。
- 运营助手，以及运营身份调用这份 C 端 profile。

## 3. 一轮发送怎么走

```mermaid
flowchart TD
  player[播放页]
  history[videoDocHistory]
  read[读本片会话]
  send[videoDocSend]
  gate{门禁通过}
  deny[直接返回]
  agent[pi-agent-core]
  model[streamFn 问一次模型]
  need{要调工具}
  tool[lookup 当前讲解]
  save[写入本片会话]
  trace[上报调用链]

  player --> history --> read --> player
  player --> send --> gate
  gate -->|否| deny --> player
  gate -->|是| agent --> model --> need
  need -->|是| tool --> agent
  need -->|否| save --> trace --> player
```

读历史不创建 Agent。只有 `videoDocSend` 在门禁通过后才进入蓝色这一段所代表的循环。图里没有单独涂色：循环是 `pi-agent-core` 到「要调工具」再回到它自己的那一圈。

## 4. 播放页入口

布局保持现有播放页：播放器、资料、关联商品，下面是对话区。对话区文案是针对本条讲解提问。没有转人工，没有跳转客服。

两个动作都在云函数 `agent`：

| 动作 | 入参 | 结果 |
| --- | --- | --- |
| `videoDocHistory` | `videoId` | 本片消息列表。没有会话时列表为空 |
| `videoDocSend` | `videoId`、`text`、`requestId`，可选 `currentTimeSec` | 本片消息列表。成功时包含新的助手消息 |

`requestId` 由播放页为这一次点击生成。同一条发送的重试必须复用它。新的一次发送换一个新的 id。空值、超过 64 字或含空白字符时拒绝。

`currentTimeSec` 不传，或传非负整数。它只写成「约第 N 秒」，放进这一轮的用户消息。不拖动播放器，也不提供抽帧工具。

身份只用 `cloud.getWXContext().OPENID`。播放页提问不要求先做商城登录。云开发给出的匿名 openid 可以提问。下单仍走商城。客户端传上来的 openid 无效。

## 5. 门禁

下列任一不满足，都不创建 Agent，也不写助手消息。

| 条件 | 失败码 |
| --- | --- |
| 没有 openid | `FORBIDDEN` |
| 没有 `videoId`，或问题为空，或问题超过 500 字 | `BAD_INPUT` |
| `requestId` 或 `currentTimeSec` 不合法 | `BAD_INPUT` |
| 片子不存在、是草稿或已下架 | `NOT_FOUND` |
| 内容安全未通过 | `CONTENT_REJECTED` |
| 同一 scope、同一 `requestId` 仍在运行，或 scope 内已有另一轮在运行 | `IN_PROGRESS` |
| 这个用户、这支片子、这一分钟内的新提问已达 6 次 | `RATE_LIMITED` |

内容安全沿用现网 `msgSecCheck`。本地可以用 `SKIP_CONTENT_CHECK=1`，正式环境不可以。未通过时不写用户消息。

scope 是这个 openid 加上这个 `videoId`。幂等键是 scope 的哈希加上 `requestId`。同一键已经成功：返回原来的助手消息，状态 `replayed`，不再创建 Agent。同一键上次失败过：保留用户消息，最多再自动跑一次。第二次仍失败则停止自动恢复。

通过之后先写用户消息，再把控制记录置为 `running`，然后创建 Agent。

## 6. 播放页 profile

profile 是 `video_doc`，版本 `v1`。它不是第二套循环，只规定这一轮交给 Agent 的材料。

- 系统提示：只根据工具返回的当前讲解回答。问到其他视频或其他型号时，告诉用户回讲解搜索或打开对应播放页。引用商品时，正文末尾可以给出 `{"cards":[{"type":"shop_product","id":"..."}]}`，id 必须来自工具结果。不得假装自己是全站客服。
- 工具：只有 `lookup_current_video_doc`。
- 历史：把本片已经落库的用户正文和助手正文放进 `initialState.messages`。不放上一轮的工具原文。
- 模型名：工作台按场景保存。播放页读 `video_doc`。没保存时用 `hy3`。客户端不能在提问时改模型名。

换提示词、工具或权限时递增版本。运行记录保存实际执行的版本。

## 7. Agent 循环

云函数每次调用都新建一个 `Agent`，调用结束不保留这个对象。

```mermaid
flowchart TD
  start[新建 Agent]
  ask[streamFn]
  reply{回复里有工具调用}
  check[beforeToolCall]
  stop[挡住并结束本轮]
  exec[执行 lookup]
  text[取出助手正文]
  start --> ask --> reply
  reply -->|有| check
  check -->|未超过 5 次| exec --> ask
  check -->|第 6 次| stop
  reply -->|没有| text
```

`streamFn` 收到的是这个包规定的对话和工具声明。它向模型要一步回复，并把回复转成这个包要求的助手事件流。事件里可以是文字，也可以是工具调用。

模型发出工具调用之后，由 `Agent` 校验参数，再进入 `beforeToolCall`。第 6 次调用在这里挡住，本轮以 `TIMEOUT` 结束。通过之后才执行工具。工具内部再限制 5 秒。整轮从创建 Agent 起超过 20 秒，调用 `agent.abort()`。正在执行的工具要响应该取消。

工具执行使用顺序模式。播放页一轮里只有一个工具，不并行。

小程序不订阅这些事件。云函数只在 `prompt` 结束后读取最终助手消息、工具名和 token 数。

## 8. 这一个工具

`lookup_current_video_doc` 没有业务参数。执行时只能读取门禁已经确认的那个 `videoId`。

返回字段：

- `title`、`intro`、`tags`、`brandName`、`modelName`
- 已有转写时带上 `transcript`
- `products`：该视频 `video_shop_links` 上状态为已上架的商品，每项含 `id`、`name`、`priceFen`

不返回播放秒数。不读取其他 `videoId`。未上架商品不出现。这个工具不写数据库。

## 9. 模型通道

`streamFn` 使用 `cloud.ai().createModel('cloudbase').generateText`。模型名来自第 6 节。云函数不读取视频预处理的 `TOKENHUB_*`，也不读取语音识别密钥。`cloud.ai()` 不可用时返回 `MODEL_UNAVAILABLE`，不编造正文。

这一次调用必须把工具声明发给模型，否则模型无法提出 `lookup_current_video_doc`。同时必须让工具调用回到 `Agent`，而不是在云开发 SDK 里执行：

- 不调用 `registerFunctionTool`。
- 不把 `maxSteps` 设成大于 1 的自动工具循环。
- `generateText` 若只能在 SDK 内部把工具跑完，就改用能返回 `tool_calls` 的单步接口，再把它转成 `streamFn` 的事件流。

`@earendil-works/pi-ai` 只提供这个包所要求的模型描述和消息类型。不配置它的外部厂商，不在问答云函数里保存模型密钥。

依赖是 `wx-server-sdk`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`。云函数目前是 CommonJS。接入前先确认这两个包能在云函数的 Node 里加载。加载方式不改变上面的分工。

## 10. 落库与上报

用户看见的消息只有一份。

| 集合 | 内容 |
| --- | --- |
| `video_doc_threads` | 一个 openid 加一个 `videoId` 一条 |
| `video_doc_messages` | 用户和助手的可见正文。助手消息带 `meta.source=agent`、profile 版本、`agentRunId`、卡片 |
| `agent_runs` | `requestId`、`agentRunId`、profile、版本、scope 哈希、主体类型、状态、错误码、时间。不存提示词、正文、工具原文、openid |

助手消息写成功后，把这一轮标为 `succeeded`。失败时用户消息保留，控制记录标为 `failed`，不写一条编造的助手正文。

卡片只有 `video`、`shop_product`、`order`。播放页这个工具只会产出 `shop_product`。id 必须出现在本轮工具结果里，否则丢掉。模型写下的链接和未知类型也丢掉。

落库之后、函数返回之前，把 `gate`、`model`、`tool`、`persist` 报到 Forseti。路径是云托管服务 `forseti` 的 `POST /v1/traces`，头里带 `X-WX-SERVICE: forseti`。密钥只用云函数环境变量。Span 带状态、耗时、错误类别、是否进过模型、profile、版本、scope 哈希、模型名和 token 数。工具 span 只带工具名和结果码。不含提示词、用户正文、工具原文、openid 和密钥。导出失败只记云开发日志。

Forseti 的服务本身不在本仓库构建。

## 11. 客服怎样共用

客服不在本期实现。接进来时遵守下面的边界，避免再写一套循环。

小程序不直接调用客服 profile。`ticketing` 先确认线程属于当前用户。状态机以 `cloudfunctions/ticketing/lib/csThreadState.js` 为准：`open`、`waiting_human`、`human`、`closed`。只有 `open` 才创建 Agent。其余状态只追加用户消息。

领取账号、用户点击转人工，以及现有规则已经处理的「没有我要的讲解」，仍走 `ticketing`，不进入 Agent。

进入时 profile 为 `customer_service`，版本 `v1`。模型名单独存在工作台的客服场景，缺省也是 `hy3`。系统提示要求：只根据工具结果回答；没有依据就说明不知道，并提示转人工或去讲解、商城搜索；不编造物流和发货时间。消息继续写在 `cs_threads`、`cs_messages`。

工具只有三个：

| 工具 | 行为 |
| --- | --- |
| `search` | 调用现有 `search`。本期只发送已经会返回讲解结果的 `scene=video`。不直接读 `search_chunks` |
| `own_orders` | 用户 id 只用当前主体。忽略模型传入的 openid。只返回待付款、已付款、已关闭 |
| `escalate` | 请求现有状态机转人工，不直接改线程文档。同一 `requestId` 重放时不得再次转人工 |

次数、单次超时、整轮 20 秒、`abort` 和上报与播放页共用。转人工成功之后，这条线程的后续用户消息不再创建 Agent。

## 12. 错误

门禁拒绝和幂等重放用正常返回，不抛未捕获异常。

| 码 | 何时 | 是否创建 Agent |
| --- | --- | --- |
| `BAD_INPUT` | 文本、`requestId`、播放位置不合法 | 否 |
| `NOT_FOUND` | 讲解不可见 | 否 |
| `FORBIDDEN` | 没有 openid，或主体不是普通用户 | 否 |
| `CONTENT_REJECTED` | 内容安全未通过 | 否 |
| `IN_PROGRESS` | 这一轮或这个 scope 已在运行 | 否 |
| `RATE_LIMITED` | 超过每分钟 6 次 | 否 |
| `DOMAIN_UNAVAILABLE` | 讲解或商品端口失败 | 已创建则停止 |
| `MODEL_UNAVAILABLE` | 云开发模型不可用，或没有返回文字 | 已尝试 |
| `TIMEOUT` | 工具次数、单次工具或整轮超时 | 已创建则停止 |

给用户看的文案只说明能否重试。不包含供应商错误、堆栈和内部 id。播放页超时的文案不提供转人工。

## 13. 测试

自动化不依赖真实模型：

- 缺 `videoId`、未上架、空问题、非法 `requestId` 都不创建 Agent。
- 假的 `streamFn` 先返回一次工具调用，再返回正文。断言 lookup 只收到门禁里的那个 `videoId`，未上架商品被滤掉。
- `streamFn` 发出的请求带有工具声明，并且没有把工具函数注册进云开发 SDK。
- 第 6 次工具调用被挡住。20 秒到了会 `abort`。
- 模型写出的商品 id 若不在工具结果里，卡片被丢掉。
- 同一个 `requestId` 成功后再发，不第二次调用 `streamFn`。
- 上报的 span 不含提示词、正文、工具原文和 openid。上报失败时助手消息仍在。

真实模型只在工作台做一次固定短句调用，不作为上面这些测试的通过条件。

## 14. 实现顺序

先做播放页：门禁、这一个工具、`streamFn`、落库和上报。客服 profile 等这条链路验收后再接到 `ticketing`。不要在同一次改动里改检索、支付和工单状态机。

实现从 `dev` 迁出短分支，不在 `dev-vector-search` 上做。
