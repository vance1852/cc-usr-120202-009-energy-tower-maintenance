# 闭式能源塔热泵 · 供热承诺核对与运行组合服务

一套可离线运行的 Node.js（ESM，**零第三方运行依赖**）服务，覆盖题目要求的五类能力：

1. **设备接入**：热泵 / 循环泵 / 能源塔 / 热量表 / 现场控制器分别登记，每台热泵、循环泵、能源塔持有**独立运行资格**；铭牌能力只作参考，资格失效（隔离、资格吊销、试运失败等）后组合立即不可下发。
2. **维护办理**：隔离、取样（介质检测）、试运转、控制配置确认、恢复、关闭、延期的完整工单状态机；恢复加入须同时满足试运转合格证据、控制配置确认，并考虑仍在执行的供热窗口。
3. **运行组合配置**：组合由具体设备 + 回路介质 + 室外塔能力 + 实测/回执证据共同判定有效能力；`base/alt/W-base/W-standby/W-boost/W-super` 等组合可定义、评估、下发、分段切换。
4. **热量遥测**：控制器/计量消息按信封契约接入，`messageId` 去重；累计热量表更换或复位后**进入新的计量代际**，旧代际累计保留；热源表热量与区域侧用热分开台账。
5. **供热承诺核对**：多区域承诺各有最低量与最低时段，可延期部分单独确认、单独记账；已生效承诺不得无痕取消；无法全覆盖时保存**受限范围与恢复条件**；输出未兑现承诺与下一次可调整范围。

所有数据、时间、设备、人员均为本地合成，不连接真实设施或外部服务。使用物理设备前必须以外部岗位的真实回执为准。

## 快速开始

```bash
node --version            # 需要 Node.js >= 20（开发环境为 Node 24）

npm test                  # 22 个 node:test 用例：契约资料 + 核心规则 + 两套场景 + HTTP API
npm run check             # 校验 fixtures/scenario.json 原始消息契约
npm run check:handover    # 交班场景三条办理路径冒烟（关键不变量）

npm start                # 启动 HTTP 服务（默认 3000，PORT=3100 npm start 可改端口）
                          # 打开 http://127.0.0.1:3000/ 得到中文核对看板

npm run demo:handover     # 回放 handover-scenario.json：分支一/分支二/试运失败变体，打印交班说明
npm run demo:second       # 回放第二组“西站”设备/区域/维护事件，在 5 个检查点打印五类查询
```

HTTP 服务启动后播种第二组场景 `fixtures/scenario-b.json` 到 `T+135min`（HP-W1 已隔离、W-standby 已回执），可用看板按钮或 API 推进到后续检查点（断网重连核对、受限范围、W-super 试运失败、延期履约）。

## 目录结构

```
src/
  core/
    kernel.mjs        # 逻辑时钟、领域错误、区间/重叠工具
    policy.mjs        # 纯判定：设备资格、介质有效期、组合能力、承诺覆盖、占用、下一可调范围、恢复门槛
    service.mjs       # EnergyService：状态仓库 + 全部业务办理 + 消息接入/去重 + 查询聚合 + 审计账本
    simulator.mjs     # 本地控制器/热量表/区域表消息模拟（信封构造、重发、回执、复位）
    handover.mjs      # handover-scenario.json 物化、before 接入、两条分支 + 失败变体回放与文本报告
    scripted.mjs      # 声明式场景脚本回放器（fixtures/scenario-b.json 的 setup/timeline）
  api/server.mjs      # node:http 路由、角色门禁、JSON 契约、模拟控制、静态看板
  cli/
    serve.mjs         # npm start 入口
    demo-handover.mjs # 交班三路径演示（--branch=1|2|fail，--json）
    demo-second.mjs   # 西站五检查点查询演示（--json 输出完整快照）
    check-handover.mjs# 交班冒烟断言
public/index.html     # 零构建中文运维看板（五类查询 + 模拟推进 + 消息注入）
fixtures/
  scenario.json       # 原始设备消息契约资料（既有，结构校验 + 3 个测试）
  scenario-b.json     # 第二组设备/区域/维护事件的声明式时间线（64 步）
handover-scenario.json# 交班合成场景：A/B 区、base/alt、共用 before、两条 branches
test/
  scenario.test.mjs   # 既有契约资料测试
  core.test.mjs       # 资格/介质/代际/离线包络/期望实际分离/恢复门槛/受限范围
  handover.test.mjs   # 交班两分支与失败变体的关键不变量
  scenario-b.test.mjs # 西站五个检查点与全量回放
  api.test.mjs        # HTTP API、角色 403/200、模拟推进、消息去重、看板
docs/message-contract.md # 原始消息字段契约说明
```

## 关键领域规则（代码与测试共同固化）

- **资格独立**：组合所需的每台热泵、循环泵、能源塔都必须在 `t` 时刻资格有效且无活动隔离；一台失效只阻断依赖它的组合，不株连其他组合。`nameplate-full` 这类含已隔离设备的“旧铭牌口径”组合会被标记不可下发，其名义能力不得用于供热核算。
- **介质结果有边界**：`MediumTest` 绑定 `loopId` 与半开区间 `[validFrom, validUntil)`，且 `result=pass` 才提供介质系数；换回路、过有效期、结论失败都使组合物理不可用。
- **能力核算**：`effectiveCapacity = nominalCapacity × mediumFactor × outdoorFactor`；室外塔能力来自不晚于 `t` 的最新遥测（可显式给 `towerFactor`）。能否守承诺还要检查组合 `allowsZoneIds` 与同时段负荷合计。
- **实测 + 回执双门槛**：需要 `tested+ack` 的组合，缺实测证据时 `issueCombination` 抛 `PROOF_REQUIRED`；实测合格只代表“可下发”，**只有控制器回执（`configuration_applied`/`device-ack`）才把 `actualCombinationId` 改为该组合**。切换计划分段记录旧组合段与新组合段，回执时刻为边界。
- **期望与实际不混项**：控制器同时保存 `expectedCombinationId`（后台计划）与 `actualCombinationId`（现场事实）。回执/状态报告与期望不一致时生成 `Reconciliation` 冲突记录，系统绝不自动用期望覆盖实际；闭合方式为 `adopt-actual`（校正期望并作废旧排队命令）或 `reissue-expected`（在线重新下发并等回执）。
- **离线安全包络**：控制器离线时 `issueCombination` 只把期望置位、命令置 `queued`，不动实际；本地调整（设定值/包络内组合/设备动作）必须命中已确认的 `safetyEnvelope`（组合白名单、设定区间、动作白名单），否则 `BLOCKED`。重连的 `controller_state_report` 携带本地已完成启停，先核对再决定是否重发。
- **计量代际**：`heat_meter_reset`/`heat_meter_replaced` 关闭当前代际并开新代际（新 `epoch`、新 `generationNo`）；增量按 `messageId` 幂等，携带旧 `deviceEpoch` 的迟到增量仍归入对应旧代际。
- **承诺与延期分账**：`minimum-commitment-signed` 产生不可删除的承诺与原始时段；`defer-accepted` 产生独立 `Deferral` 记录并把 `currentPeriod` 指向新窗口，`originalPeriod` 永久保留。取消 B 的后段保留有硬门槛：替代组合已回执 **且** B 的最低量已实际交付，否则拒绝。
- **受限范围**：无法全部满足时 `declareRestriction` 保存 `preservedMinimums`（当时可遵守的最低承诺及依据）、`restrictedZones`（受限区域与安排）、`recoveryConditions`（可核对的恢复条件）；恢复后可 `resolveRestriction`，记录永久留档。
- **维护恢复四条件**：工单恢复时 `recoveryBlockers` 检查试运转合格证据、与目标组合一致的控制配置确认，并列出执行中窗口/未闭合核对等考量；有硬阻断即 `BLOCKED`。恢复只解除设备隔离与资格，**不会自动切换实际组合**。

## 交班场景如何被办理（handover-scenario.json）

统一演练时钟（整点小时，内部换算 `H(h)=h*60` 分钟）。共用 `before` 已回放为真实办理：12h A(最低6，独立保证，不可延期) 与 B(最低4，可延期须确认) 承诺生效；13h `base` 回执成为实际组合（能力6，仅允许 A）；14h 备用热泵 HP-HT-2 隔离（旧铭牌全组合 `nameplate-full` 随即不可用）；16h `alt` 实测合格、设备就绪，但**尚无回执**，并存在 B 的 `[21,26]` 保护预留与 C 的 `[22,27]` 申请。

- **分支一 `segmented-switch`（分段切换）**：16h 调度先行下发 `alt` 期望，`base` 继续实际保障 A；17h 收到 `alt` 回执后完成分段切换；18h A 实供 6、19h B 实供 4；20h 在“已回执 + 已实供”双门槛满足后取消 B 的后段保留；21h 受理 C 窗口 `[22,27]` 并在 24h 实供。报告明确给出 16h 当刻只有 CM-A 可遵守、19h 起 A/B 均履约，以及各区域的新安排。
- **分支二 `hold-original`（保留原组合直到收尾）**：17h B 确认延期到 `[21,26]`（独立延期记录）；18h A 由 `base` 交付 6；20h B 后段保留维持占用；21h A 窗口收尾边界才下发并回执 `alt`；22h B 在延期窗口内交付 4 并核销预留；C 因 B 占用设备顺延到 `[26,30]`，28h 实供。
- **失败变体 `trial-failure-recovery`**：把 16h 的 alt 实测改为失败：17h 仅 `base` 可调度（可守 CM-A=6），系统保存 `RS-HT-FAIL-01`（含 5 条恢复条件），原 B 后段预留/窗口转受限；23h 重试过 + 控制配置确认，24h 下发并回执 alt，B 在新窗口 `[24,30]` 履约、C 排入 `[30,34]`，受限范围闭合留档。

运行：`npm run demo:handover`（文本报告）或 `node src/cli/demo-handover.mjs --branch=fail --json`。

## 第二组场景（fixtures/scenario-b.json，西站）

独立设备/区域/事件集，时间为自 08:00 起的分钟数，被 HTTP 服务与 `npm run demo:second` 共用同一个 `ScriptedPlayer`：

- 设备：`HP-W1`(14kW)、`HP-W2`(11kW)、`HP-W3`(12kW，380min 新接入)、`PP-W1` 循环泵、`ET-W1` 能源塔、`HM-W1` 热量表（220min 更换→代际2，700min 复位→代际3）、`CTRL-W` 控制器。
- 区域：D 医院（最低8，独立保证，08–16）、E 办公（5，可延期）、F 商业（6，须确认）、G 新增配套（10，400min 签约，原窗 11:00–21:00）。
- 组合：`W-base`(16)、`W-standby`(12)、`W-boost`(22，须实测+回执)、`W-super`(30，扩容，须实测+回执)。
- 关键剧情：125min 隔离 HP-W1 → W-base 阻断，W-standby 在介质0.9×室外0.8 下能力 8.64 仅够 D；160min 新介质检测；200min D 交付；220min 换表；235min 确认离线安全包络；240min 断网；260min 后台乐观下发 W-boost 被 `PROOF_REQUIRED` 拒绝（脚本登记为预期错误）；270min 包络内设定值调整；290/295min HP-W1 试运合格 + 配置确认；300min 恢复（带回执行中 E/F 窗口考量）；305min 离线排队下发 W-boost；320min 重连状态报告（含离线期间循环泵停启）产生 `REC-1`；330min 核对闭合（reissue-expected）；335/336min 在线重发并回执切 W-boost；420min 核算 E+F+G 重叠负荷超出 W-boost 折减能力，保存 `RS-W-001` 与 4 条恢复条件；470min W-super 试运失败；520/560min E/F 交付；620min G 确认延期 `[720,840]`；760min G 交付 10；800min 受限范围闭合；WO-W3 失败工单保留至下一检修窗口。

## HTTP API

所有写接口接受 JSON；运维办理要求头 `x-actor-role: maintenance_operator`（或 `service_manager`），调度/组合/承诺要求 `energy_dispatcher`（或 `service_manager`）；角色也可放在 body.actorRole。未带角色返回 403。错误体为 `{ "error": { "code", "message", "details" } }`。

五类查询（无需角色）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 服务与当前演练时钟 |
| GET | `/api/overview?at=` | 全量快照（设备/组合/承诺/工单/表计/账本/下一范围） |
| GET | `/api/available-combinations?at=` | 每个组合的有效能力、设备资格、介质/室外系数、阻断原因、actual/expected 标记 |
| GET | `/api/running-config?controllerId=&at=` | 期望 vs 实际、包络、排队命令、本地调整、未闭合核对 |
| GET | `/api/heat-delivered?meterId=&generationId=&zoneId=` | 分代际累计热量与增量、区域侧用热 |
| GET | `/api/commitments/unfulfilled?at=` | 未兑现承诺 + 活动/历史受限范围 |
| GET | `/api/next-adjustment?at=&controllerId=` | 可下发/阻断组合、控制器离线规则、工单恢复阻断与窗口考量、占用边界 |
| GET | `/api/devices` `/api/zones` `/api/windows` `/api/work-orders` `/api/work-orders/:id` `/api/meters` `/api/restrictions` `/api/reconciliations` `/api/events?limit=` `/api/sim/script` | 明细与账本 |

主要办理（POST）：

- 接入/配置：`/api/devices`、`/api/loops`、`/api/zones`、`/api/combinations`、`/api/combinations/:id/mark-tested`
- 承诺与窗口：`/api/commitments`（签最低承诺）、`/api/windows`、`/api/windows/:id/accept`、`/api/dispatch/defer`、`/api/dispatch/reservations`、`/api/dispatch/restrictions`、`/api/restrictions/:id/resolve`、`/api/reconcile`
- 控制器/调度：`/api/controllers/:id/issue`（下发期望）、`/api/controllers/:id/ack`（现场回执）、`/api/controllers/:id/link`、`/api/controllers/:id/envelope`、`/api/controllers/:id/local-adjustment`、`/api/controllers/:id/state-report`、`/api/reconciliations/:id/resolve`
- 维护：`/api/maintenance/orders`（开单）、`/:id/isolate`、`/:id/sample`、`/:id/trial`、`/:id/confirm-config`、`/:id/recover`、`/:id/close`；另有 `/api/media-tests`、`/api/samples`
- 消息与模拟：`POST /api/messages`（接入信封）、`POST /api/sim/advance {minutes|to}`、`/api/sim/next-checkpoint`、`/api/sim/run-all`、`/api/sim/reset`

示例：

```bash
# 五类查询
curl -s http://127.0.0.1:3000/api/available-combinations | jq .
curl -s http://127.0.0.1:3000/api/commitments/unfulfilled | jq .

# 运维办理：隔离设备（带角色头）
curl -X POST http://127.0.0.1:3000/api/maintenance/orders/WO-W1/isolate \
  -H 'content-type: application/json' -H 'x-actor-role: maintenance_operator' \
  -d '{"deviceIds":["HP-W1"],"at":125,"reason":"清洗隔离"}'

# 注入一条控制器回执消息（messageId 重复投递会被去重）
curl -X POST http://127.0.0.1:3000/api/messages -H 'content-type: application/json' -d '{
  "envelopeId":"env-demo-1","messageId":"msg-demo-ack-1","operation":"configuration_applied",
  "deviceId":"CTRL-W","observedAt":135,
  "payload":{"controllerId":"CTRL-W","configuration":"W-standby"}}'

# 推进模拟到下一检查点
curl -X POST http://127.0.0.1:3000/api/sim/next-checkpoint
```

## 消息契约与模拟

`src/core/simulator.mjs` 产生的信封与 `docs/message-contract.md` 的公共字段一致：`envelopeId`（一次接收封装）、`messageId`（原始设备消息，跨链路重投不变）、`deviceId`/`deviceEpoch`、`reportedBy`、`operation`、`sequence`（仅同代际内线索）、`observedAt`/`receivedAt`（本演练为统一演练时钟的数值分钟）、`payload`。`EnergyService.ingestMessage` 按 `operation` 路由（`configuration_applied`、`device_ack`、`controller_link`、`controller_state_report`、`local_adjustment`、`heat_increment`、`heat_meter_reset/replaced`、`medium_sampled/medium_result/alternate_test`、`trial_run_reported`、`maintenance_started/part_isolated`、`outdoor_telemetry`、`consumption_observed` 等），并保证：

- 相同 `messageId` 第二次到达返回 `{duplicate:true, reason:"messageId-redelivery"}`，不产生第二份设备事实；新 `envelopeId` 仍登记接收链路。
- 未知操作只登记账本，不产生业务状态（前向兼容）。

`fixtures/scenario.json` 是题目最初提供的原始封装资料（含迟到 `observedAt!==receivedAt` 与重复 `messageId` 线索），仍由 `src/scenario-validator.mjs` 与 `npm test` 校验；`handover-scenario.json` 是交班剧情数据，由 `src/core/handover.mjs` 执行；`fixtures/scenario-b.json` 是可交互的第二组场景脚本。

## 测试

`npm test` 使用内置 `node --test`，共 22 个用例，覆盖：契约资料结构与重复线索；介质区间/独立资格/能力核算；计量代际与幂等；离线包络拒绝越界调整、期望实际分离与重连核对闭合；维护恢复四类门槛；受限范围；交班两分支与失败变体的关键不变量（含取消预留双门槛、21h 边界切换、C 顺延）；西站五个检查点与全量回放（64 步、三代计量、唯一预期拒绝）；HTTP 状态码/角色/模拟/去重/看板。

## 边界与免责

本项目是**合成台账与调度逻辑的本地实现**，用于复现和解释“维护后仍按铭牌算能力、断网旧组合、重连覆盖本地启停、承诺无痕取消、维护完即上线”等问题的正确处理方式。它不控制真实设备、不连接企业系统；任何面向物理设备的切换、隔离、恢复都必须以现场岗位的真实回执和安全规程为准。
