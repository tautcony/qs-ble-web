# Web 与 App 实现差异对照（逐指令核对）

样本：`QUANSHENG-1.1.0-68.apk`（Flutter，业务在 `libapp.so`）
证据来源：`_analysis/blutter_out/asm/walkie_talkie_main/...`（blutter 还原的 ARM64 反汇编）
**新增硬证据**：`btsnoop_hci.log`（Android 真机抓包，1705 条记录）及其解析脚本 `tools/parse_hci.py` / `tools/parse_att.py`。下表凡标「HCI」的结论均以抓包为准，asm 推断冲突时按抓包纠正。
对照对象：`uvk10-web/src/**`（本工具）

标记：✅ 一致　⚠️ 行为不同但可接受　❌ 不一致（真机必错）

## 1. 帧层

| 项 | App | Web | 结论 |
|---|---|---|---|
| 帧头/帧尾 | `AB CD` / `DC BA`（`K8FrameCodec::encode` 0x772678、0x772940/0x772964） | 同 | ✅ |
| LEN | `PLEN + 4`（0x772604 `add x3, x2, #4` → `strh`@2） | 同 | ✅ |
| 整帧长 | `PLEN + 12`（0x77260c `add x5, x3, #8` 分配） | 同 | ✅ |
| CRC 算法 | init `0xFFFF`、poly `0x8408`、8 轮、末 `mvn & 0xFFFF`（k8_crc 0x771bfc / 0x771cc4 / 0x771d1c） | CRC-16/X-25 同参数 | ✅ |
| CRC 覆盖域 | **HCI：帧内 `TYPE\|PLEN\|PAYLOAD`（`[4, 8+PLEN)`）**。700/701/707/708 四种帧反推全部吻合；此前 asm 读成 payload-only 是错的 | 原按 payload-only；已改为 `subarray(4, 8+plen)` | ❌→✅ 这是零回包主因之一 |
| 解码长度校验 | 先查 `len == LEN+8`，再查 `LEN == PLEN+4`（0x771634、0x771834） | 同（顺序不同，错误码同为 2） | ✅ |
| CRC=0xFFFF 豁免 | `cmp x3,#0xffff` 命中则跳过校验（0x77187c） | 一律校验 | ⚠️ 更严格，不影响正常设备 |
| 流重组 | `K8FrameBuffer.addChunk`（0x7710xx） | `FrameStream` 按 `AB CD` 扫描、失败前移 1 B | ⚠️ 策略近似，未逐行等价证明 |

## 2. 报文布局（最大差异所在）

### K8

| 报文 | App 实际布局 | Web 修改前 | Web 现在 |
|---|---|---|---|
| 读请求 | **HCI：实测 12 B / 整帧 24 B**，`addr u32@0 \| len u16@4 \| 0@6..7 \| cookie u32@8`；asm 的 `Allocate(0x18)` 只是缓冲区容量 | 原 24 B（多 12 B 补零） | ❌→✅ 已改为 12 B，零回包主因之二 |
| 写请求 280 B | `addr u32@0 \| len u16@4 \| flag u8@6 \| 0@7 \| cookie u32@8 \| data@12`；**flag 恒为 1**（调用点 `r2 = 1`） | flag = 0 | ❌ 已改默认 1 |
| 请求 cookie | **HCI：700 握手 magic@0，243 次 707 全是 `DB 60 F0 9E`**；写请求同一 u32 | 原递增流水号 2/3/4…，仅用于日志 | ❌→✅ 已改为握手后锁定 magic；这是握手成功但读写零回包的直接原因 |
| APRS 733 载荷 | `len u16@0 \| 0 u16@2 \| AX.25 帧@4`（帧 ≤128 B，734 回 1 B 状态） | 原按裸 AX.25 帧下发 | ❌→✅ 已补齐 4 B 头 |
| 读应答 | `addr u32@0 \| len u16@4 \| 6..7 未被读取 \| data@8`；要求 payload ≥ 8（0xbe002c），数据 `sublistView(8, len+8)`（0xbe012c） | 头按 6 B 解析，`data@6`，且不匹配就"整段当数据" | ❌ 已改 8 B 头 + 严格 |
| 写应答 | `addr u32@0`，要求 ≥ 4（0xbe20xx 对应 K8 为 `ldr@0`；`tryPeekResponseAddress` 对 708/710 均取 `u32@0`） | 读 `u32@0` + `len u16@4`，宽容 | ✅ 地址一致；已改为只读地址 |

### K82（与 K8 完全不同，早期版本直接套用了 K8 布局）

| 报文 | App 实际布局 | Web 修改前 | Web 现在 |
|---|---|---|---|
| 读请求 16 B | `addr u16@0 \| len u8@2 \| 0@3 \| cookie u32@4`（`_checkU16Address`、0xbe5040 分配 0x10、0xbe5094/0xbe50b8/0xbe50d4/0xbe50f8）；cookie 按同会话 magic 处理 | 按 K8：24 B、u32 地址；cookie 递增 | ❌ 已改布局；cookie 按同令牌实现（K82 未抓包，待确认） |
| 写请求 272 B | `addr u16@0 \| len u8@2 \| 0@3 \| data@4`（0xbe22e8 分配 0x110、拷贝区间 4..`0x88`） | 按 K8：280 B、data@12 | ❌ 已改 |
| 读应答 | `addr u16@0 \| len u8@2 \| 第 3 字节未被读取 \| data@4`，要求 ≥ 4（0xbe4d78 / 0xbe4dc8 / 0xbe4df0 / 0xbe4e28） | 按 K8：`data@6` | ❌ 已改 4 B 头 |
| 写应答 | `addr u16@0`，要求 ≥ 2（0xbe20a0、0xbe20ec） | 读 u32 → 恒不匹配，会误抛“地址不符” | ❌ 已改 |

> 两协议共用的上限：单次数据 ≤ 128 B（K8 `cmp x6,#0x80`、K82 `_checkDataLength` 同值）。

## 3. 握手

| 项 | App | Web | 结论 |
|---|---|---|---|
| 请求长度/内容 | **HCI：24 B / 整帧 36 B**，`magicCode u32@0`、`timestamp u32@4`、其余 16 B 全 0；asm 的 48 是缓冲区容量。`magicCode` 还是后续读/写 cookie 的来源 | 原 48 B / 60 B；后来虽改对长度但 cookie 仍用流水号 | ❌→✅ 已改为 24 B，并由会话层锁定 magic 作 cookie |
| 应答长度 | 必须**正好 52 B**（`_requireLength(..., 52, "connection response")` 0xbe79f4） | 不校验，仅日志提示 | ⚠️ 更宽容 |
| 应答布局 | **HCI：版本串实测 `8.01.49\0`，仅 8 B**；`8..15` 是随机字节。asm 的 C 字符串区域是 16 B 上限，不是实际文本长度 | 原取满 16 B，会把随机字节拼进版本串 | ❌→✅ 已改为遇 NUL 截止 |
| 字段名映射 | `magicCode / advanceFlag / versionString / paramsVersion / passwordValid / randCode / uuid`（K8SessionState.toJson 0xbe770c–0xbe7894） | 名称已知，和字节的逐一对应未钉死 | ⚠️ 仍按“原始载荷 + 候选”展示 |
| 超时 | 握手显式 1000 ms（`Duration@a51c01`） | 1000 ms | ✅ |
| 重发次数 | `request` 默认 `retries = 0`，握手只发一发（0xbe73d8 参数表里只有 `requireHandshake` / `timeout`） | 原 `Math.max(1, opts.retries)` 强制多发一次（日志里的“重试 1/1”） | ❌→✅ 已改为按 `opts.retries`（BLE 首探=0） |
| 型号→协议 | `DeviceModule.list`：`("K8", "UV-K10 Pro", assets/K8.json)`，且 `protocolIdForModelName("K8") = "k8.default"`（0x49d69c–0x49d6c8、0x428fbc） | 默认 K8，可自动回落 K82 | ✅ **UV-K10 Pro 就是 K8 模块**，协议族没选错 |

## 4. 会话/时序

| 项 | App | Web | 结论 |
|---|---|---|---|
| 单帧超时 | `request` 默认 `timeout = Duration@a51c01 = 1000 ms`（0x76ee80） | 原 150 ms → 现 1000 ms | ❌→✅ 150 ms 在真机上会假超时并重复写 |
| 写后节流 | 每次写完固定 `Future.delayed(150 ms)`（`Duration@a51c81`，0x76eb38）再取应答 | 靠等应答，不额外 sleep | ⚠️ 功能等价，批量读更快 |
| 重试退避 | 超时后清待答槽位、等 200 ms（`0x76ed90`）再重发；`0x772218` 的 150 ms 是超时后的宽限，不是重试间隔 | 150 ms | ⚠️ 间隔略短，功能等价 |
| 应答匹配 | 按 `expectedAddress` 过滤（`tryPeekResponseAddress` 只对 708/710 取 `u32@0`），地址不符抛 `K8MessageException("...address mismatch: expected=…, actual=…")` | 只按消息号匹配，地址在解析后校验 | ⚠️ 单请求串行下等价；地址不符现在也会抛错 |
| 读长度不符 | 抛异常（0xbe0100 `b.ne` → 异常） | 记录日志、接受截断数据 | ⚠️ 有意放宽（避免读末尾被截断就失败） |
| 写/重启门禁 | `passwordValid` 未通过前抛 `"K8 write/reboot is blocked until password authentication is confirmed"` | 不做门禁（由设备判定） | ⚠️ 未接线，因为该标志的字节位置未钉死 |
| 协议探测 | `ProtocolHandshakeIdentifier._probeOrder()` 依次试 | K8 无应答→换 K82（可关） | ⚠️ 顺序近似，未含 UV5 |

## 5. 链路层（BLE）

| 项 | App | Web | 结论 |
|---|---|---|---|
| 写类型 | **HCI：246 次 `Write Request(0x12)` + 246 次 `Write Response(0x13)`，`Write Command(0x52)` 为 0**。此前 asm 读出的 "withoutResponse=true" 是误读 | 原默认 NR 且先试 NR | ❌→✅ 已恢复默认带响应写；NR 只作对照探测 |
| 整帧 vs 分片 | `_writeOnceAllowLong`：整帧一次 `write` 先试，失败才按 `clamp(mtu-3,20,250)` 分片，片间 15 ms | 整帧一次写优先，被拒才分片；**降级会在日志里写明**（原来静默） | ⚠️ 若模组不重组跨包帧，分片必丢；日志现在能区分 |
| 连接后稳定期 | `_subscribeAllNotifications` 完成后 `Future.delayed(300 ms)`（`Duration@a51bd1 = 0x493e0`）才发首帧 | 原 0 ms（连上立刻握手）；现 300 ms | ❌→✅ 过早发首帧会被模组丢弃 |
| 片间节流 | `send` 里每片写完 `Future.delayed(Duration@a51d51 = 0x3a98 = 15 ms)`（0x76f54c） | 8 ms → 15 ms | ✅ 已对齐 |
| MTU | `requestMtu(253)`，失败回退 `requestMtu(78)`；分片 = `clamp(mtu-3, 20, 250)`（0x480c74 / 0x480c28 / 0x480b00 / 0x76f42c） | Chrome 不暴露 MTU；先试整帧一次 ATT 写（≤512 B），失败退回 `chunkSize`（默认 20） | ⚠️ K8 写请求整帧 292 B 会走 15 次 20 B 写，比 App 慢；建议按实际 MTU 调 `chunkSize` |
| 写特征 | profile 只有 `ff12 + fff2/fff3`（`fff1` 是死代码） | `fff2 → fff3 → fff1`，握手超时后逐特征试发锁定 | ✅ 已对齐（实测优先） |
| 通知订阅 | `_subscribeAllNotifications` 遍历 service 内**每个**可通知特征 | 同样订阅全部 | ✅ |
| 写忙重试 | `201 WRITE_REQUEST_BUSY` 最多 5 次，退避 `min(100·2^N, 800)` ms（`0x76f7a8` 起） | 3 次，20/40/60 ms（`BUSY_HINTS`） | ⚠️ 次数/退避更短，真机极端拥塞时可能先放弃 |
| 页缓存 | 读块 128 B、页 256 B（`putPage` 0x100 / 0x80） | 128 B 顺序读，无缓存 | ⚠️ 功能等价，无缓存 |

**真机实测 GATT（UV-K10Pro-7270）**：service `ff12`，特征只有三个 —— `FFF1[read]`、`FFF2[write]`、`FFF3[notify]`。也就是说：

- 可写特征**只有一个** `FFF2`，"写错特征"这条可以排除；
- 可通知特征**只有一个** `FFF3`，且已成功订阅；
- `FFF2` 只广播 `write`（ATT 属性 0x08），没有 writeNR（0x04）—— 这与 HCI 抓包里 App 全程用 Write Request 完全一致。
- **配对/加密已排除**：HCI 全程无 SMP 包、无 `LE Start Encryption`、无 `Encryption Change`；曾被当作加密命令的 #599 实际是 LE Connection Update（tshark 确认）。
- 探测保留 `[NR]` / `[WR]` 双写类型对照，但默认走带响应写，与 App 一致。

## 6. 数据模型/编解码

| 项 | App | Web | 结论 |
|---|---|---|---|
| 频率 | u32 LE / 100000，首字节 `0xFF` 视为空信道 | 同 | ✅ 读回 147.12345 与写入一致 |
| 名称 | 定长 GB2312、`0x00` 结尾 | 同（映射表 7445 项） | ✅ |
| 寻址 | `field.addr + offset`，表 `addr` 可能为 0 而真实基址在字段上 | 同（struct 表取最小字段地址为 base） | ✅ |
| 写粒度 | 数据模型带 `dirty` 标记，按脏字段/区间回写 | 整段读→改→整段写（K8 信道 64 B、设置区 50 B） | ⚠️ 写范围更宽（值来自刚读到的镜像，风险低） |
| K82 字段语义 | K82.json 本身多为 `byteNN` 占位 | 如实渲染为 byteNN | ⚠️ 数据源限制，非实现差异 |

## 7. 本轮修改清单

**HCI 抓包后的纠正（2026-12-08 22:10，最高优先级）**

1. `src/protocol/frame.ts`：CRC 计算域 payload-only → `TYPE|PLEN|PAYLOAD`（编码、解码、UI 拆解三处）。
2. `src/protocol/opcodes.ts`：`CONNECT_REQUEST_SIZE` 48 → 24；`READ_REQUEST_SIZE.K8` 24 → 12。
3. `src/protocol/messages.ts`：版本串遇 NUL 截止（真机 `8.01.49\0`）；新增从握手载荷取会话 cookie；`buildAprsPayload` 补齐 `len | 0 | 帧` 头。
4. `src/protocol/session.ts`：握手后锁定 `cookie = 700/1300 magic`，读写请求共用，不再递增流水号。
5. `src/transport/webBluetooth.ts` / `src/stores/radio.ts` / `views/ConnectView.vue`：写类型默认恢复带响应写（App 实测 Write Request），清理"App 用 NR"的残留文案。
6. `tools/ble_probe.py`、`tools/ble_auth.py`、`tools/parse_att.py`：CRC 域统一为 `[4,8+PLEN)`；probe 自检同时覆盖 700/707 且校验 cookie=magic。
7. 验证：网页生成的 700/707 帧与抓包**逐字节一致**（707 含 `DB60F09E` cookie）；`npm run build` 通过。

**此前各轮的修改（保留备查）**

1. `src/protocol/opcodes.ts`：请求/应答头长度按协议区分（K8 24/280/8/4，K82 16/272/4/2）。
2. `src/protocol/messages.ts`：`buildReadRequest/buildWriteRequest/parseReadResponse/parseWriteResponse` 全部改为协议感知，K8 写 flag 默认 1，读应答严格按头解析。
3. `src/protocol/session.ts`：会话超时 150 → 1000 ms、退避 150 ms、握手 1000 ms；地址不符抛错。
4. `src/transport/mock.ts`：模拟设备的请求解析与应答构造改成与真机同布局（K8 8 B 读头 / 4 B 写应答；K82 4 B 读头 / 2 B 写应答），握手应答按 `0..15 版本串 + 16/18 + 20..51` 摆放。
5. `README.md`：补 K8/K82 头布局表、时序说明。
6. `src/transport/webBluetooth.ts`：写模式默认改 NR（特征不支持时退回）、连接后加 300 ms 稳定期、片间 15 ms。
7. `src/stores/radio.ts` + `views/ConnectView.vue`：默认值与提示同步（NR 开启、15 ms）。

## 8. 仍未对齐（需要真机或更多反汇编）

1. 握手应答里 `advanceFlag / paramsVersion / passwordValid` 与各字节的逐一对应（真机 701 已抓到：`8.01.49\0` + 随机字节，可继续解析）。
2. `K82ParameterReadResponse` 的 `len` 是否也参与长度校验（当前按“≥4 且 data=4..4+len”实现）。
3. App 的 `dirty` 回写是否精确到字段区间（影响写范围）。
4. `K8FrameBuffer` 的乱序/残帧丢弃策略是否与 `FrameStream` 完全一致。
