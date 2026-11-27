# 120 条四套架构独立端到端实测

查询为 Benchmark-120 的 Q001 到 Q120。四套架构分开冷嵌入，查询和架构都串行。同一条查询内部，关键词、查询嵌入加相似度、主动召回这三段互不依赖，外层秒表包含它们的并行墙钟，再接该架构自己的融合或重排序。B 不发主动召回。不跨架构复用召回或重排结果。

RAG 阈值 0.600，候选上限 30，评价窗口 15。视频快照 78 条，标准答案 445 行 v16。Prompt 和模型参数没有改动。本轮 HTTP 自动重试关闭。

这 120 条是 Benchmark-120 的全量独立端到端实测。n=120 时最近秩 P95 的下标是 113，从 0 计，不是样本最大值。查询和架构都串行，每套冷嵌入，所以它不是线上并发延迟。

## 墙钟分位

主统计保留超时、降级和正常空返回。

A 主统计 n=120：P50 15837 ms，P95 20021 ms。n=120 时最近秩 P95 的下标是 113，从 0 计，不是样本最大值。
A 去掉该架构召回超时后的对照 n=78：P50 13212 ms，P95 18878 ms。这列不是主统计。
超时：Q002、Q003、Q006、Q010、Q011、Q014、Q016、Q017、Q018、Q019、Q024、Q025、Q027、Q030、Q033、Q034、Q042、Q044、Q051、Q052、Q054、Q059、Q062、Q063、Q064、Q069、Q070、Q072、Q075、Q083、Q084、Q085、Q090、Q092、Q093、Q094、Q095、Q098、Q102、Q112、Q114、Q116。降级：无。正常空返回：Q037、Q038、Q039、Q040、Q068、Q073、Q078、Q079、Q080、Q088、Q099、Q113、Q115、Q117、Q118、Q119、Q120。

B 主统计 n=120：P50 2050 ms，P95 4135 ms。n=120 时最近秩 P95 的下标是 113，从 0 计，不是样本最大值。
B 去掉该架构召回超时后的对照 n=120：P50 2050 ms，P95 4135 ms。这列不是主统计。
超时：无。降级：无。正常空返回：Q002、Q011、Q012、Q037、Q038、Q039、Q040、Q042、Q043、Q047、Q060、Q066、Q068、Q069、Q073、Q075、Q078、Q079、Q080、Q084、Q087、Q088、Q089、Q090、Q093、Q095、Q098、Q099、Q100、Q102、Q105、Q107、Q113、Q114、Q115、Q117、Q118、Q119、Q120。

C1 主统计 n=120：P50 19049 ms，P95 23946 ms。n=120 时最近秩 P95 的下标是 113，从 0 计，不是样本最大值。
C1 去掉该架构召回超时后的对照 n=75：P50 15120 ms，P95 21722 ms。这列不是主统计。
超时：Q002、Q005、Q006、Q011、Q012、Q013、Q014、Q015、Q016、Q017、Q018、Q019、Q024、Q025、Q027、Q028、Q029、Q032、Q034、Q043、Q044、Q050、Q054、Q056、Q058、Q059、Q062、Q063、Q064、Q068、Q075、Q077、Q083、Q085、Q090、Q092、Q094、Q095、Q098、Q100、Q104、Q112、Q114、Q116、Q118。降级：无。正常空返回：Q037、Q038、Q039、Q040、Q042、Q078、Q079、Q080、Q088、Q099、Q102、Q115、Q117、Q119、Q120。

C2 主统计 n=120：P50 16470 ms，P95 20535 ms。n=120 时最近秩 P95 的下标是 113，从 0 计，不是样本最大值。
C2 去掉该架构召回超时后的对照 n=79：P50 14335 ms，P95 19542 ms。这列不是主统计。
超时：Q001、Q003、Q005、Q006、Q011、Q014、Q016、Q018、Q019、Q024、Q025、Q027、Q028、Q031、Q032、Q033、Q044、Q045、Q049、Q054、Q056、Q059、Q061、Q062、Q064、Q065、Q068、Q069、Q070、Q077、Q083、Q084、Q085、Q090、Q092、Q094、Q102、Q104、Q112、Q114、Q118。降级：无。正常空返回：Q012、Q037、Q038、Q039、Q040、Q042、Q043、Q078、Q079、Q080、Q087、Q088、Q099、Q100、Q115、Q117、Q119、Q120。

## 逐查询外层墙钟

| 架构 | 查询 | 墙钟 ms | 结果 | 召回 | 排序 |
| --- | --- | ---: | --- | --- | --- |
| A | Q001 | 13134 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q002 | 20024 | timeout | TIMEOUT | NOT_USED  |
| A | Q003 | 20009 | timeout | TIMEOUT | NOT_USED  |
| A | Q004 | 13601 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q005 | 14915 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q006 | 20020 | timeout | TIMEOUT | NOT_USED  |
| A | Q007 | 13212 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q008 | 10556 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q009 | 11800 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q010 | 20014 | timeout | TIMEOUT | NOT_USED  |
| A | Q011 | 20014 | timeout | TIMEOUT | NOT_USED  |
| A | Q012 | 18310 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q013 | 18878 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q014 | 20016 | timeout | TIMEOUT | NOT_USED  |
| A | Q015 | 12622 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q016 | 20016 | timeout | TIMEOUT | NOT_USED  |
| A | Q017 | 20010 | timeout | TIMEOUT | NOT_USED  |
| A | Q018 | 20017 | timeout | TIMEOUT | NOT_USED  |
| A | Q019 | 20008 | timeout | TIMEOUT | NOT_USED  |
| A | Q020 | 8991 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q021 | 17951 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q022 | 14038 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q023 | 11006 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q024 | 20012 | timeout | TIMEOUT | NOT_USED  |
| A | Q025 | 20021 | timeout | TIMEOUT | NOT_USED  |
| A | Q026 | 12917 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q027 | 20016 | timeout | TIMEOUT | NOT_USED  |
| A | Q028 | 12849 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q029 | 17853 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q030 | 20009 | timeout | TIMEOUT | NOT_USED  |
| A | Q031 | 15326 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q032 | 19874 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q033 | 20019 | timeout | TIMEOUT | NOT_USED  |
| A | Q034 | 20016 | timeout | TIMEOUT | NOT_USED  |
| A | Q035 | 12957 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q036 | 9919 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q037 | 6724 | empty | OK_EMPTY | NOT_USED  |
| A | Q038 | 15078 | empty | OK_EMPTY | NOT_USED  |
| A | Q039 | 19130 | empty | OK_EMPTY | NOT_USED  |
| A | Q040 | 12749 | empty | OK_EMPTY | NOT_USED  |
| A | Q041 | 8152 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q042 | 20007 | timeout | TIMEOUT | NOT_USED  |
| A | Q043 | 12618 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q044 | 20019 | timeout | TIMEOUT | NOT_USED  |
| A | Q045 | 13131 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q046 | 11068 | ok | OK_EMPTY | NOT_USED  |
| A | Q047 | 8276 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q048 | 9381 | ok | OK_EMPTY | NOT_USED  |
| A | Q049 | 19245 | ok | OK_EMPTY | NOT_USED  |
| A | Q050 | 18692 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q051 | 20019 | timeout | TIMEOUT | NOT_USED  |
| A | Q052 | 20012 | timeout | TIMEOUT | NOT_USED  |
| A | Q053 | 17183 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q054 | 20009 | timeout | TIMEOUT | NOT_USED  |
| A | Q055 | 16713 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q056 | 12664 | ok | OK_EMPTY | NOT_USED  |
| A | Q057 | 13260 | ok | OK_EMPTY | NOT_USED  |
| A | Q058 | 17233 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q059 | 20007 | timeout | TIMEOUT | NOT_USED  |
| A | Q060 | 8774 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q061 | 12426 | ok | OK_EMPTY | NOT_USED  |
| A | Q062 | 20015 | timeout | TIMEOUT | NOT_USED  |
| A | Q063 | 20016 | timeout | TIMEOUT | NOT_USED  |
| A | Q064 | 20010 | timeout | TIMEOUT | NOT_USED  |
| A | Q065 | 10096 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q066 | 17269 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q067 | 11579 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q068 | 13357 | empty | OK_EMPTY | NOT_USED  |
| A | Q069 | 20011 | timeout | TIMEOUT | NOT_USED  |
| A | Q070 | 20021 | timeout | TIMEOUT | NOT_USED  |
| A | Q071 | 10272 | ok | OK_EMPTY | NOT_USED  |
| A | Q072 | 20023 | timeout | TIMEOUT | NOT_USED  |
| A | Q073 | 11575 | empty | OK_EMPTY | NOT_USED  |
| A | Q074 | 13755 | ok | OK_EMPTY | NOT_USED  |
| A | Q075 | 20018 | timeout | TIMEOUT | NOT_USED  |
| A | Q076 | 10117 | ok | OK_EMPTY | NOT_USED  |
| A | Q077 | 13983 | ok | OK_EMPTY | NOT_USED  |
| A | Q078 | 15617 | empty | OK_EMPTY | NOT_USED  |
| A | Q079 | 7213 | empty | OK_EMPTY | NOT_USED  |
| A | Q080 | 15479 | empty | OK_EMPTY | NOT_USED  |
| A | Q081 | 9229 | ok | OK_EMPTY | NOT_USED  |
| A | Q082 | 14362 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q083 | 20008 | timeout | TIMEOUT | NOT_USED  |
| A | Q084 | 20019 | timeout | TIMEOUT | NOT_USED  |
| A | Q085 | 20021 | timeout | TIMEOUT | NOT_USED  |
| A | Q086 | 11563 | ok | OK_EMPTY | NOT_USED  |
| A | Q087 | 14251 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q088 | 15837 | empty | OK_EMPTY | NOT_USED  |
| A | Q089 | 14548 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q090 | 20021 | timeout | TIMEOUT | NOT_USED  |
| A | Q091 | 16774 | ok | OK_EMPTY | NOT_USED  |
| A | Q092 | 20020 | timeout | TIMEOUT | NOT_USED  |
| A | Q093 | 20011 | timeout | TIMEOUT | NOT_USED  |
| A | Q094 | 20009 | timeout | TIMEOUT | NOT_USED  |
| A | Q095 | 20019 | timeout | TIMEOUT | NOT_USED  |
| A | Q096 | 7472 | ok | OK_EMPTY | NOT_USED  |
| A | Q097 | 15419 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q098 | 20011 | timeout | TIMEOUT | NOT_USED  |
| A | Q099 | 12171 | empty | OK_EMPTY | NOT_USED  |
| A | Q100 | 16675 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q101 | 13046 | ok | OK_EMPTY | NOT_USED  |
| A | Q102 | 20016 | timeout | TIMEOUT | NOT_USED  |
| A | Q103 | 18409 | ok | OK_EMPTY | NOT_USED  |
| A | Q104 | 14278 | ok | OK_EMPTY | NOT_USED  |
| A | Q105 | 12118 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q106 | 8502 | ok | OK_EMPTY | NOT_USED  |
| A | Q107 | 16306 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q108 | 8618 | ok | OK_EMPTY | NOT_USED  |
| A | Q109 | 8495 | ok | OK_EMPTY | NOT_USED  |
| A | Q110 | 15056 | ok | OK_EMPTY | NOT_USED  |
| A | Q111 | 14150 | ok | OK_EMPTY | NOT_USED  |
| A | Q112 | 20009 | timeout | TIMEOUT | NOT_USED  |
| A | Q113 | 12163 | empty | OK_EMPTY | NOT_USED  |
| A | Q114 | 20013 | timeout | TIMEOUT | NOT_USED  |
| A | Q115 | 17123 | empty | OK_EMPTY | NOT_USED  |
| A | Q116 | 20021 | timeout | TIMEOUT | NOT_USED  |
| A | Q117 | 14200 | empty | OK_EMPTY | NOT_USED  |
| A | Q118 | 16223 | empty | OK_EMPTY | NOT_USED  |
| A | Q119 | 13898 | empty | OK_EMPTY | NOT_USED  |
| A | Q120 | 10367 | empty | OK_EMPTY | NOT_USED  |
| B | Q001 | 2811 | ok | — | OK  |
| B | Q002 | 356 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q003 | 2044 | ok | — | OK  |
| B | Q004 | 2462 | ok | — | OK  |
| B | Q005 | 2836 | ok | — | OK  |
| B | Q006 | 3271 | ok | — | OK  |
| B | Q007 | 2050 | ok | — | OK  |
| B | Q008 | 1955 | ok | — | OK  |
| B | Q009 | 7581 | ok | — | OK  |
| B | Q010 | 3204 | ok | — | OK  |
| B | Q011 | 344 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q012 | 290 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q013 | 2559 | ok | — | OK  |
| B | Q014 | 4053 | ok | — | OK  |
| B | Q015 | 2655 | ok | — | OK  |
| B | Q016 | 2500 | ok | — | OK  |
| B | Q017 | 3054 | ok | — | OK  |
| B | Q018 | 2720 | ok | — | OK  |
| B | Q019 | 7735 | ok | — | OK  |
| B | Q020 | 2772 | ok | — | OK  |
| B | Q021 | 2478 | ok | — | OK  |
| B | Q022 | 1964 | ok | — | OK  |
| B | Q023 | 2821 | ok | — | OK  |
| B | Q024 | 4516 | ok | — | OK  |
| B | Q025 | 5103 | ok | — | OK  |
| B | Q026 | 2312 | ok | — | OK  |
| B | Q027 | 2295 | ok | — | OK  |
| B | Q028 | 1915 | ok | — | OK  |
| B | Q029 | 3851 | ok | — | OK  |
| B | Q030 | 3627 | ok | — | OK  |
| B | Q031 | 2125 | ok | — | OK  |
| B | Q032 | 2156 | ok | — | OK  |
| B | Q033 | 2551 | ok | — | OK  |
| B | Q034 | 3082 | ok | — | OK  |
| B | Q035 | 2068 | ok | — | OK  |
| B | Q036 | 2024 | ok | — | OK  |
| B | Q037 | 292 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q038 | 221 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q039 | 355 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q040 | 340 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q041 | 2747 | ok | — | OK  |
| B | Q042 | 339 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q043 | 327 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q044 | 2080 | ok | — | OK  |
| B | Q045 | 2265 | ok | — | OK  |
| B | Q046 | 2159 | ok | — | OK  |
| B | Q047 | 369 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q048 | 2400 | ok | — | OK  |
| B | Q049 | 2254 | ok | — | OK  |
| B | Q050 | 3661 | ok | — | OK  |
| B | Q051 | 3198 | ok | — | OK  |
| B | Q052 | 3468 | ok | — | OK  |
| B | Q053 | 2327 | ok | — | OK  |
| B | Q054 | 2062 | ok | — | OK  |
| B | Q055 | 2152 | ok | — | OK  |
| B | Q056 | 3577 | ok | — | OK  |
| B | Q057 | 2305 | ok | — | OK  |
| B | Q058 | 5228 | ok | — | OK  |
| B | Q059 | 4762 | ok | — | OK  |
| B | Q060 | 351 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q061 | 3248 | ok | — | OK  |
| B | Q062 | 4135 | ok | — | OK  |
| B | Q063 | 3282 | ok | — | OK  |
| B | Q064 | 1997 | ok | — | OK  |
| B | Q065 | 2032 | ok | — | OK  |
| B | Q066 | 347 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q067 | 2177 | ok | — | OK  |
| B | Q068 | 320 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q069 | 341 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q070 | 1909 | ok | — | OK  |
| B | Q071 | 1890 | ok | — | OK  |
| B | Q072 | 2830 | ok | — | OK  |
| B | Q073 | 217 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q074 | 1892 | ok | — | OK  |
| B | Q075 | 323 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q076 | 2231 | ok | — | OK  |
| B | Q077 | 2450 | ok | — | OK  |
| B | Q078 | 309 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q079 | 334 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q080 | 316 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q081 | 2906 | ok | — | OK  |
| B | Q082 | 1973 | ok | — | OK  |
| B | Q083 | 2430 | ok | — | OK  |
| B | Q084 | 309 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q085 | 2136 | ok | — | OK  |
| B | Q086 | 2980 | ok | — | OK  |
| B | Q087 | 336 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q088 | 326 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q089 | 320 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q090 | 237 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q091 | 2507 | ok | — | OK  |
| B | Q092 | 2893 | ok | — | OK  |
| B | Q093 | 232 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q094 | 1959 | ok | — | OK  |
| B | Q095 | 331 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q096 | 2006 | ok | — | OK  |
| B | Q097 | 2535 | ok | — | OK  |
| B | Q098 | 314 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q099 | 295 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q100 | 317 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q101 | 1988 | ok | — | OK  |
| B | Q102 | 291 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q103 | 1961 | ok | — | OK  |
| B | Q104 | 2160 | ok | — | OK  |
| B | Q105 | 323 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q106 | 1862 | ok | — | OK  |
| B | Q107 | 350 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q108 | 2120 | ok | — | OK  |
| B | Q109 | 1934 | ok | — | OK  |
| B | Q110 | 1885 | ok | — | OK  |
| B | Q111 | 1975 | ok | — | OK  |
| B | Q112 | 2415 | ok | — | OK  |
| B | Q113 | 325 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q114 | 280 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q115 | 336 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q116 | 2029 | ok | — | OK  |
| B | Q117 | 203 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q118 | 316 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q119 | 303 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q120 | 385 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q001 | 15331 | ok | OK_NONEMPTY | OK  |
| C1 | Q002 | 20010 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q003 | 20880 | ok | OK_NONEMPTY | OK  |
| C1 | Q004 | 12770 | ok | OK_NONEMPTY | OK  |
| C1 | Q005 | 22252 | timeout | TIMEOUT | OK  |
| C1 | Q006 | 22899 | timeout | TIMEOUT | OK  |
| C1 | Q007 | 12576 | ok | OK_NONEMPTY | OK  |
| C1 | Q008 | 15578 | ok | OK_NONEMPTY | OK  |
| C1 | Q009 | 25964 | ok | OK_NONEMPTY | OK  |
| C1 | Q010 | 18458 | ok | OK_NONEMPTY | OK  |
| C1 | Q011 | 20020 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q012 | 20016 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q013 | 22398 | timeout | TIMEOUT | OK  |
| C1 | Q014 | 23694 | timeout | TIMEOUT | OK  |
| C1 | Q015 | 22442 | timeout | TIMEOUT | OK  |
| C1 | Q016 | 22561 | timeout | TIMEOUT | OK  |
| C1 | Q017 | 23159 | timeout | TIMEOUT | OK  |
| C1 | Q018 | 22282 | timeout | TIMEOUT | OK  |
| C1 | Q019 | 27142 | timeout | TIMEOUT | OK  |
| C1 | Q020 | 15777 | ok | OK_EMPTY | OK  |
| C1 | Q021 | 20616 | ok | OK_NONEMPTY | OK  |
| C1 | Q022 | 19227 | ok | OK_NONEMPTY | OK  |
| C1 | Q023 | 13692 | ok | OK_NONEMPTY | OK  |
| C1 | Q024 | 23846 | timeout | TIMEOUT | OK  |
| C1 | Q025 | 24575 | timeout | TIMEOUT | OK  |
| C1 | Q026 | 14000 | ok | OK_NONEMPTY | OK  |
| C1 | Q027 | 22036 | timeout | TIMEOUT | OK  |
| C1 | Q028 | 21849 | timeout | TIMEOUT | OK  |
| C1 | Q029 | 24630 | timeout | TIMEOUT | OK  |
| C1 | Q030 | 20743 | ok | OK_NONEMPTY | OK  |
| C1 | Q031 | 21722 | ok | OK_NONEMPTY | OK  |
| C1 | Q032 | 22244 | timeout | TIMEOUT | OK  |
| C1 | Q033 | 14301 | ok | OK_NONEMPTY | OK  |
| C1 | Q034 | 22594 | timeout | TIMEOUT | OK  |
| C1 | Q035 | 15789 | ok | OK_NONEMPTY | OK  |
| C1 | Q036 | 12465 | ok | OK_NONEMPTY | OK  |
| C1 | Q037 | 8377 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q038 | 8490 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q039 | 11759 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q040 | 17351 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q041 | 16308 | ok | OK_NONEMPTY | OK  |
| C1 | Q042 | 9692 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q043 | 20022 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q044 | 21647 | timeout | TIMEOUT | OK  |
| C1 | Q045 | 12174 | ok | OK_EMPTY | OK  |
| C1 | Q046 | 17271 | ok | OK_EMPTY | OK  |
| C1 | Q047 | 10585 | ok | OK_NONEMPTY | OK  |
| C1 | Q048 | 13315 | ok | OK_EMPTY | OK  |
| C1 | Q049 | 18799 | ok | OK_EMPTY | OK  |
| C1 | Q050 | 23381 | timeout | TIMEOUT | OK  |
| C1 | Q051 | 14196 | ok | OK_NONEMPTY | OK  |
| C1 | Q052 | 22327 | ok | OK_NONEMPTY | OK  |
| C1 | Q053 | 21423 | ok | OK_NONEMPTY | OK  |
| C1 | Q054 | 21899 | timeout | TIMEOUT | OK  |
| C1 | Q055 | 16320 | ok | OK_NONEMPTY | OK  |
| C1 | Q056 | 23846 | timeout | TIMEOUT | OK  |
| C1 | Q057 | 13650 | ok | OK_EMPTY | OK  |
| C1 | Q058 | 26707 | timeout | TIMEOUT | OK  |
| C1 | Q059 | 25041 | timeout | TIMEOUT | OK  |
| C1 | Q060 | 12331 | ok | OK_NONEMPTY | OK  |
| C1 | Q061 | 14596 | ok | OK_EMPTY | OK  |
| C1 | Q062 | 23946 | timeout | TIMEOUT | OK  |
| C1 | Q063 | 22998 | timeout | TIMEOUT | OK  |
| C1 | Q064 | 21826 | timeout | TIMEOUT | OK  |
| C1 | Q065 | 18050 | ok | OK_NONEMPTY | OK  |
| C1 | Q066 | 13717 | ok | OK_NONEMPTY | OK  |
| C1 | Q067 | 18755 | ok | OK_NONEMPTY | OK  |
| C1 | Q068 | 20013 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q069 | 18706 | ok | OK_NONEMPTY | OK  |
| C1 | Q070 | 13074 | ok | OK_EMPTY | OK  |
| C1 | Q071 | 13519 | ok | OK_EMPTY | OK  |
| C1 | Q072 | 22337 | ok | OK_EMPTY | OK  |
| C1 | Q073 | 11394 | ok | OK_NONEMPTY | OK  |
| C1 | Q074 | 15035 | ok | OK_EMPTY | OK  |
| C1 | Q075 | 20014 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q076 | 9965 | ok | OK_NONEMPTY | OK  |
| C1 | Q077 | 22202 | timeout | TIMEOUT | OK  |
| C1 | Q078 | 12136 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q079 | 8113 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q080 | 12825 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q081 | 13591 | ok | OK_EMPTY | OK  |
| C1 | Q082 | 16353 | ok | OK_NONEMPTY | OK  |
| C1 | Q083 | 22315 | timeout | TIMEOUT | OK  |
| C1 | Q084 | 20467 | ok | OK_NONEMPTY | OK  |
| C1 | Q085 | 21842 | timeout | TIMEOUT | OK  |
| C1 | Q086 | 20709 | ok | OK_EMPTY | OK  |
| C1 | Q087 | 20626 | ok | OK_NONEMPTY | OK  |
| C1 | Q088 | 17160 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q089 | 19513 | ok | OK_NONEMPTY | OK  |
| C1 | Q090 | 20022 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q091 | 9544 | ok | OK_EMPTY | OK  |
| C1 | Q092 | 22935 | timeout | TIMEOUT | OK  |
| C1 | Q093 | 19049 | ok | OK_NONEMPTY | OK  |
| C1 | Q094 | 21866 | timeout | TIMEOUT | OK  |
| C1 | Q095 | 20022 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q096 | 15782 | ok | OK_EMPTY | OK  |
| C1 | Q097 | 18946 | ok | OK_EMPTY | OK  |
| C1 | Q098 | 20016 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q099 | 11999 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q100 | 20015 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q101 | 15156 | ok | OK_EMPTY | OK  |
| C1 | Q102 | 13454 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q103 | 16825 | ok | OK_NONEMPTY | OK  |
| C1 | Q104 | 21979 | timeout | TIMEOUT | OK  |
| C1 | Q105 | 19979 | ok | OK_NONEMPTY | OK  |
| C1 | Q106 | 11832 | ok | OK_EMPTY | OK  |
| C1 | Q107 | 17385 | ok | OK_NONEMPTY | OK  |
| C1 | Q108 | 9340 | ok | OK_EMPTY | OK  |
| C1 | Q109 | 17370 | ok | OK_NONEMPTY | OK  |
| C1 | Q110 | 15120 | ok | OK_NONEMPTY | OK  |
| C1 | Q111 | 13745 | ok | OK_EMPTY | OK  |
| C1 | Q112 | 22238 | timeout | TIMEOUT | OK  |
| C1 | Q113 | 20558 | ok | OK_NONEMPTY | OK  |
| C1 | Q114 | 20014 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q115 | 6285 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q116 | 22154 | timeout | TIMEOUT | OK  |
| C1 | Q117 | 12701 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q118 | 20011 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q119 | 11453 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q120 | 9153 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q001 | 20272 | timeout | TIMEOUT | OK  |
| C2 | Q002 | 19270 | ok | OK_NONEMPTY | OK  |
| C2 | Q003 | 20442 | timeout | TIMEOUT | OK  |
| C2 | Q004 | 10096 | ok | OK_NONEMPTY | OK  |
| C2 | Q005 | 20506 | timeout | TIMEOUT | OK  |
| C2 | Q006 | 20499 | timeout | TIMEOUT | OK  |
| C2 | Q007 | 16765 | ok | OK_NONEMPTY | OK  |
| C2 | Q008 | 6864 | ok | INVALID_IDS | OK  |
| C2 | Q009 | 20298 | ok | OK_NONEMPTY | OK  |
| C2 | Q010 | 14129 | ok | OK_NONEMPTY | OK  |
| C2 | Q011 | 20019 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q012 | 8295 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q013 | 15187 | ok | OK_NONEMPTY | OK  |
| C2 | Q014 | 20542 | timeout | TIMEOUT | OK  |
| C2 | Q015 | 11393 | ok | OK_NONEMPTY | OK  |
| C2 | Q016 | 20491 | timeout | TIMEOUT | OK  |
| C2 | Q017 | 18542 | ok | OK_NONEMPTY | OK  |
| C2 | Q018 | 20472 | timeout | TIMEOUT | OK  |
| C2 | Q019 | 20419 | timeout | TIMEOUT | OK  |
| C2 | Q020 | 7361 | ok | OK_NONEMPTY | OK  |
| C2 | Q021 | 19542 | ok | OK_NONEMPTY | OK  |
| C2 | Q022 | 9045 | ok | OK_EMPTY | OK  |
| C2 | Q023 | 15260 | ok | OK_NONEMPTY | OK  |
| C2 | Q024 | 20546 | timeout | TIMEOUT | OK  |
| C2 | Q025 | 20315 | timeout | TIMEOUT | OK  |
| C2 | Q026 | 9731 | ok | OK_NONEMPTY | OK  |
| C2 | Q027 | 20257 | timeout | TIMEOUT | OK  |
| C2 | Q028 | 20481 | timeout | TIMEOUT | OK  |
| C2 | Q029 | 19754 | ok | OK_NONEMPTY | OK  |
| C2 | Q030 | 16253 | ok | OK_NONEMPTY | OK  |
| C2 | Q031 | 20487 | timeout | TIMEOUT | OK  |
| C2 | Q032 | 20455 | timeout | TIMEOUT | OK  |
| C2 | Q033 | 20232 | timeout | TIMEOUT | OK  |
| C2 | Q034 | 10387 | ok | OK_NONEMPTY | OK  |
| C2 | Q035 | 10031 | ok | OK_NONEMPTY | OK  |
| C2 | Q036 | 10694 | ok | OK_NONEMPTY | OK  |
| C2 | Q037 | 10523 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q038 | 6473 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q039 | 14890 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q040 | 10342 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q041 | 10541 | ok | OK_NONEMPTY | OK  |
| C2 | Q042 | 14920 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q043 | 16043 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q044 | 20535 | timeout | TIMEOUT | OK  |
| C2 | Q045 | 20521 | timeout | TIMEOUT | OK  |
| C2 | Q046 | 16156 | ok | OK_EMPTY | OK  |
| C2 | Q047 | 8124 | ok | OK_NONEMPTY | OK  |
| C2 | Q048 | 12708 | ok | OK_EMPTY | OK  |
| C2 | Q049 | 20468 | timeout | TIMEOUT | OK  |
| C2 | Q050 | 13937 | ok | OK_NONEMPTY | OK  |
| C2 | Q051 | 16470 | ok | OK_NONEMPTY | OK  |
| C2 | Q052 | 19276 | ok | OK_NONEMPTY | OK  |
| C2 | Q053 | 20012 | ok | OK_NONEMPTY | OK  |
| C2 | Q054 | 20438 | timeout | TIMEOUT | OK  |
| C2 | Q055 | 19356 | ok | OK_NONEMPTY | OK  |
| C2 | Q056 | 20267 | timeout | TIMEOUT | OK  |
| C2 | Q057 | 12905 | ok | OK_NONEMPTY | OK  |
| C2 | Q058 | 13405 | ok | OK_NONEMPTY | OK  |
| C2 | Q059 | 20558 | timeout | TIMEOUT | OK  |
| C2 | Q060 | 13176 | ok | OK_NONEMPTY | OK  |
| C2 | Q061 | 20265 | timeout | TIMEOUT | OK  |
| C2 | Q062 | 20563 | timeout | TIMEOUT | OK  |
| C2 | Q063 | 14335 | ok | OK_NONEMPTY | OK  |
| C2 | Q064 | 20449 | timeout | TIMEOUT | OK  |
| C2 | Q065 | 20553 | timeout | TIMEOUT | OK  |
| C2 | Q066 | 18649 | ok | OK_NONEMPTY | OK  |
| C2 | Q067 | 14858 | ok | OK_EMPTY | OK  |
| C2 | Q068 | 20013 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q069 | 20013 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q070 | 20603 | timeout | TIMEOUT | OK  |
| C2 | Q071 | 13090 | ok | OK_EMPTY | OK  |
| C2 | Q072 | 17871 | ok | OK_EMPTY | OK  |
| C2 | Q073 | 9937 | ok | OK_NONEMPTY | OK  |
| C2 | Q074 | 10832 | ok | OK_EMPTY | OK  |
| C2 | Q075 | 17992 | ok | OK_NONEMPTY | OK  |
| C2 | Q076 | 9234 | ok | OK_NONEMPTY | OK  |
| C2 | Q077 | 20464 | timeout | TIMEOUT | OK  |
| C2 | Q078 | 14638 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q079 | 8920 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q080 | 14637 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q081 | 17165 | ok | OK_EMPTY | OK  |
| C2 | Q082 | 15124 | ok | OK_NONEMPTY | OK  |
| C2 | Q083 | 20374 | timeout | TIMEOUT | OK  |
| C2 | Q084 | 20022 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q085 | 20477 | timeout | TIMEOUT | OK  |
| C2 | Q086 | 15092 | ok | OK_EMPTY | OK  |
| C2 | Q087 | 15431 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q088 | 11068 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q089 | 12913 | ok | OK_NONEMPTY | OK  |
| C2 | Q090 | 20025 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q091 | 13083 | ok | OK_EMPTY | OK  |
| C2 | Q092 | 20473 | timeout | TIMEOUT | OK  |
| C2 | Q093 | 16423 | ok | OK_NONEMPTY | OK  |
| C2 | Q094 | 20465 | timeout | TIMEOUT | OK  |
| C2 | Q095 | 16575 | ok | OK_NONEMPTY | OK  |
| C2 | Q096 | 14655 | ok | OK_EMPTY | OK  |
| C2 | Q097 | 13577 | ok | OK_NONEMPTY | OK  |
| C2 | Q098 | 19251 | ok | OK_NONEMPTY | OK  |
| C2 | Q099 | 14836 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q100 | 19213 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q101 | 14959 | ok | OK_EMPTY | OK  |
| C2 | Q102 | 20024 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q103 | 14597 | ok | OK_EMPTY | OK  |
| C2 | Q104 | 20412 | timeout | TIMEOUT | OK  |
| C2 | Q105 | 11481 | ok | OK_NONEMPTY | OK  |
| C2 | Q106 | 9422 | ok | OK_EMPTY | OK  |
| C2 | Q107 | 13316 | ok | OK_NONEMPTY | OK  |
| C2 | Q108 | 10194 | ok | OK_EMPTY | OK  |
| C2 | Q109 | 12426 | ok | OK_NONEMPTY | OK  |
| C2 | Q110 | 16273 | ok | OK_EMPTY | OK  |
| C2 | Q111 | 10089 | ok | OK_EMPTY | OK  |
| C2 | Q112 | 20508 | timeout | TIMEOUT | OK  |
| C2 | Q113 | 18249 | ok | OK_NONEMPTY | OK  |
| C2 | Q114 | 20024 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q115 | 12500 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q116 | 17811 | ok | OK_NONEMPTY | OK  |
| C2 | Q117 | 18878 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q118 | 20022 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q119 | 12295 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q120 | 11896 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |

## 请求与费用

嵌入 480 次，上限 480，人民币单价未知。主动召回合计 778 次，上限 1080；A 258，C1 256，C2 264，各上限 360。B 重排序 81 次，C1 重排序 93 次，C2 94 次，各上限 120。待核 0 次。

hy3 公开单价估算 ¥1.355458，有 Token 的调用 824 次，缺少 Token 的调用 128 次。缺少的费用未知，不记为 0 元。嵌入费用未知。C2 输入 Token 32125，人民币费用未知。这不是账单。
