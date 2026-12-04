// 交班合成场景（handover-scenario.json）的可执行办理回放。
// before 是两支共用的原始来件；本模块把它们映射到 EnergyService 的真实办理，
// 再分别执行“分段切换（分支一）”和“保留原组合直到收尾（分支二）”，
// 以及题目要求的“试运转失败后下一窗口如何调度”变体。
//
// 时间轴：JSON 中 at 为统一演练时钟的整点（小时），内部换算为演练分钟 H(h)=h*60。
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { EnergyService } from "./service.mjs";
import { Clock } from "./kernel.mjs";
import { MeterSimulator, ZoneMeterSimulator } from "./simulator.mjs";
import { evaluateCombo } from "./policy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HANDOVER_SCENARIO_PATH = path.resolve(HERE, "../../handover-scenario.json");
export const H = (hour) => Math.round(Number(hour) * 60);
export const hh = (t) => `${Math.round(Number(t) / 60)}h`;

export function loadHandoverScenario(file = HANDOVER_SCENARIO_PATH) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// 把 JSON 契约物化为一台具体的、设备资格独立的站点。
// 说明：fixture 只给了组合口径，这里把 t=14 的部分隔离物化为备用热泵 HP-HT-2
// （旧“铭牌全组合” nameplate-full 含它），base/alt 则是 surviving 设备的两套配置。
export function buildHandoverWorld(options = {}) {
  const scenario = options.scenario ?? loadHandoverScenario();
  const altTestStatus = options.altTestStatus ?? "passed";
  const service = new EnergyService({ clock: new Clock(H(12)) });

  service.registerLoop({ loopId: "LOOP-HT", name: "闭式能源塔回路（交班演练）", medium: "闭式载热介质", siteId: "SITE-HT", at: H(12) });
  service.registerDevice({ deviceId: "HP-HT-1", kind: "heat_pump", label: "交班站 1#热泵（base 主用）", ratedCapacity: 7, loopId: "LOOP-HT", siteId: "SITE-HT", at: H(12) });
  service.registerDevice({ deviceId: "HP-HT-2", kind: "heat_pump", label: "交班站 2#热泵（清洗隔离对象）", ratedCapacity: 6, loopId: "LOOP-HT", siteId: "SITE-HT", at: H(12) });
  service.registerDevice({ deviceId: "PP-HT-1", kind: "circulation_pump", label: "交班站 循环泵", ratedCapacity: null, loopId: "LOOP-HT", siteId: "SITE-HT", at: H(12) });
  service.registerDevice({ deviceId: "ET-HT-1", kind: "energy_tower", label: "交班站 闭式能源塔", ratedCapacity: 12, loopId: "LOOP-HT", siteId: "SITE-HT", at: H(12) });
  service.registerMeter({ meterId: "HM-HT-1", label: "交班站 累计热量表", loopId: "LOOP-HT", siteId: "SITE-HT", at: H(12) });
  service.registerController({ controllerId: "CTRL-HT", label: "交班站 现场控制器", siteId: "SITE-HT", at: H(12), online: false });

  // 回路基线介质检测在整个演练区间有效（t=16 的 alternate-test 是 alt 组合的实测证据）。
  service.recordMediumTest({
    loopId: "LOOP-HT",
    result: "pass",
    factor: 1,
    validFrom: H(12),
    validUntil: H(32),
    at: H(12),
    testId: "MT-HT-BASE",
    evidenceRef: "synthetic-baseline-medium",
    note: "基线介质检测，仅在本回路与 [12h,32h) 有效",
  });
  service.reportOutdoor({ siteId: "SITE-HT", at: H(12), tempC: -2, towerFactor: 1, messageId: null });

  for (const zone of scenario.contract.zones) {
    service.registerZone({
      zoneId: zone.id,
      label: zone.id === "A" ? "A 区（有独立保证）" : "B 区（可延期、须确认）",
      acceptedMin: zone.acceptedMin,
      preferredSpan: [H(zone.preferredSpan[0]), H(zone.preferredSpan[1])],
      allowsDelayedAdd: zone.allowsDelayedAdd,
      independentGuarantee: zone.id === "A",
      at: H(12),
    });
  }

  service.defineCombination({
    comboId: "base",
    label: "base（原有效组合，仅允许 A，台账能力 6）",
    controllerId: "CTRL-HT",
    loopId: "LOOP-HT",
    requiredDeviceIds: ["HP-HT-1", "PP-HT-1", "ET-HT-1"],
    nominalCapacity: 6,
    allowsZoneIds: ["A"],
    earliestAt: H(13),
    at: H(12),
    note: scenario.contract.combinations.find((c) => c.id === "base")?.notes ?? "契约 base",
  });
  service.defineCombination({
    comboId: "alt",
    label: "alt（替代配置，允许 A+B，台账能力 10，须实测+回执）",
    controllerId: "CTRL-HT",
    loopId: "LOOP-HT",
    requiredDeviceIds: ["HP-HT-1", "PP-HT-1", "ET-HT-1"],
    nominalCapacity: 10,
    allowsZoneIds: ["A", "B"],
    earliestAt: H(16),
    requiresProof: "tested+ack",
    at: H(12),
  });
  // 旧铭牌口径组合：把已隔离的 HP-HT-2 仍按铭牌计入——这正是平台缺陷的对照物。
  service.defineCombination({
    comboId: "nameplate-full",
    label: "nameplate-full（旧铭牌口径对照，含 HP-HT-2）",
    controllerId: "CTRL-HT",
    loopId: "LOOP-HT",
    requiredDeviceIds: ["HP-HT-1", "HP-HT-2", "PP-HT-1", "ET-HT-1"],
    nominalCapacity: 13,
    allowsZoneIds: ["A", "B"],
    at: H(12),
    note: "仅用于演示：隔离/资格失效后不得再按铭牌计算可供热量",
  });

  const ctx = {
    scenario,
    service,
    H,
    meter: new MeterSimulator("HM-HT-1"),
    zoneMeter: new ZoneMeterSimulator(),
    altTestStatus,
    impactAt14: null,
  };

  for (const ev of scenario.before) applyBeforeEvent(service, ev, ctx);
  service.clock.set(H(16));
  return ctx;
}

// 共享 before 来件 → 服务办理/事实。
export function applyBeforeEvent(service, ev, ctx) {
  const t = H(ev.at);
  service.clock.set(t);
  switch (ev.kind) {
    case "minimum-commitment-signed":
      return service.signMinimumCommitment({
        id: `CM-${ev.area}`,
        zoneId: ev.area,
        at: t,
        actorRole: "energy_dispatcher",
        messageId: `handover-signed-${ev.area}-${ev.at}`,
        source: "handover",
      });

    case "local-configuration-ack": {
      // 13h：后台建立初始期望 base，随后收到现场回执 → actual=base。
      service.issueCombination({
        controllerId: "CTRL-HT",
        comboId: ev.configuration,
        at: t,
        actorRole: "energy_dispatcher",
        reason: "交班初始计划：base 守 A 最低承诺",
        mode: "initial",
      });
      return service.applyControllerAck({
        controllerId: "CTRL-HT",
        comboId: ev.configuration,
        at: t,
        messageId: `msg-handover-ack-${ev.configuration}-${ev.at}`,
      });
    }

    case "part-isolated": {
      const wo = service.openWorkOrder({
        workOrderId: "WO-HT-CLEAN",
        type: "cleaning",
        title: "HP-HT-2 清洗/介质取样隔离",
        targetDeviceIds: ["HP-HT-2"],
        loopId: "LOOP-HT",
        controllerId: "CTRL-HT",
        actorId: "operator-ht-1",
        actorRole: "maintenance_operator",
        reason: `某台热泵进入清洗；现场上报剩余负荷口径 remainingLoad=${ev.remainingLoad}`,
        at: t,
      });
      const result = service.isolateWorkOrder(wo.id, {
        deviceIds: ["HP-HT-2"],
        at: t,
        reason: `部分隔离 HP-HT-2；剩余有效组合按 ${ev.remainingLoad} 口径`,
        actorId: "operator-ht-1",
      });
      ctx.impactAt14 = result.impact;
      return result;
    }

    case "alternate-trial-ready":
      return service.markComboSignal(ev.configuration, "trialReadyAt", { at: t, note: "替代组合试运转准备就绪（合成）" });

    case "separate-continued-area":
      return service.declareContinuity({
        zoneId: ev.area,
        comboId: "base",
        at: t,
        statement: `${ev.area} 为有独立保证区域；替代组合仅实测未回执期间，继续由真实有效组合 base 保障`,
      });

    case "alternate-test": {
      const status = ctx.altTestStatus === "failed" && ev.status === "passed" ? "failed" : ev.status;
      return service.recordTrial({
        configurationId: ev.configuration,
        result: status === "passed" ? "passed" : "failed",
        at: t,
        messageId: `msg-handover-alt-test-${ev.at}-${status}`,
        evidence: { source: "handover-scenario", originalStatus: ev.status, status, note: status === "passed" ? "alt 实测合格" : "alt 实测失败（演练变体）" },
      });
    }

    case "device-ready":
      return service.markComboSignal(ev.configuration, "deviceReadyAt", { at: t, note: "现场设备就绪信号（不等于切换回执）" });

    case "protected-reservation": {
      const zone = service.zones.get(ev.area);
      const amount = zone?.acceptedMin ?? 4;
      const w = service.createWindow({
        windowId: `WIN-HT-${ev.area}-LATE`,
        zoneId: ev.area,
        span: [H(ev.span[0]), H(ev.span[1])],
        kind: "replacement",
        minimumAmount: amount,
        requestedAmount: amount,
        commitmentId: `CM-${ev.area}`,
        comboId: ev.configuration,
        status: "accepted",
        at: t,
        note: "受保护的后段窗口预留",
      });
      return service.createReservation({
        reservationId: `RSV-HT-${ev.area}-LATE`,
        comboId: ev.configuration,
        zoneId: ev.area,
        span: [H(ev.span[0]), H(ev.span[1])],
        amount,
        kind: "protected-reservation",
        windowId: w.id,
        at: t,
        note: `${ev.area} 后段保留（alt）`,
      });
    }

    case "resource-request": {
      if (!service.zones.has(ev.area)) {
        service.registerZone({
          zoneId: ev.area,
          label: `${ev.area} 区（新资源申请）`,
          acceptedMin: 4,
          preferredSpan: [H(ev.span[0]), H(ev.span[1])],
          allowsDelayedAdd: true,
          independentGuarantee: false,
          at: t,
        });
      }
      return service.createWindow({
        windowId: `WIN-HT-${ev.area}-REQ`,
        zoneId: ev.area,
        span: [H(ev.span[0]), H(ev.span[1])],
        kind: "request",
        requestedAmount: 4,
        status: "proposed",
        at: t,
        note: "新区域资源申请，等待调度受理与设备交还",
      });
    }

    default:
      return service.log("handover-event", { at: t, summary: `未映射的交班事件 ${ev.kind}`, details: ev });
  }
}

// 投递若干热源表增量（演示计量消息链路与代际入账）。
function emitMeterHeat(ctx, rows) {
  const out = [];
  for (const [hour, amount, id] of rows) {
    out.push(ctx.service.ingestMessage(ctx.meter.increment(amount, H(hour), { messageId: id })));
  }
  return out;
}

function zoneConsume(service, zoneId, amount, hour, messageId) {
  return service.recordZoneConsumption({ zoneId, amount, at: H(hour), messageId });
}

// ---------------------------------------------------------------------------
// 分支一：确认可用替代组合获现场应答后，分段切换
// ---------------------------------------------------------------------------

export function runSegmentedBranch(options = {}) {
  const ctx = buildHandoverWorld(options);
  const { service } = ctx;
  const answers = { mode: "segmented-switch", title: "分支一：实测+回执齐备后分段切换" };
  const timeline = [];

  // 16h 共享来件处理完：alt 已实测但无回执。调度决定分段切换并先行下发期望。
  const issue16 = service.issueCombination({
    controllerId: "CTRL-HT",
    comboId: "alt",
    at: H(16),
    actorId: "dispatcher-ht-1",
    actorRole: "energy_dispatcher",
    reason: "alt 已实测合格；先下发期望，base 继续实际保障 A，收到回执后完成分段切换",
    mode: "segmented-switch",
  });
  timeline.push({ at: H(16), action: "issue-alt-pending-ack", detail: "expected=alt, actual=base" });
  answers.complianceAtDecision = complianceSnapshot(service, H(16), [
    { time: 16, note: "alt 已实测、未回执；base 仍为实际组合" },
  ]);

  for (const ev of ctx.scenario.branches[0]) {
    service.clock.set(H(ev.at));
    switch (ev.kind) {
      case "device-ack": {
        const r = service.applyControllerAck({ controllerId: "CTRL-HT", comboId: ev.configuration, at: H(ev.at), messageId: `msg-handover-${ev.kind}-${ev.at}` });
        timeline.push({ at: H(ev.at), action: "device-ack-alt", detail: "actual=alt，分段切换完成" });
        break;
      }
      case "consumption-observed":
        zoneConsume(service, ev.area, ev.amount, ev.at, `msg-handover-cons-${ev.area}-${ev.at}`);
        timeline.push({ at: H(ev.at), action: "consumption", zone: ev.area, amount: ev.amount });
        break;
      case "replacement-window-cancelled": {
        const r = service.cancelReplacementForZone({ zoneId: ev.area, at: H(ev.at), reason: "B 已在 alt 实供 4，后段 [21,26] 保留取消", actorRole: "energy_dispatcher" });
        timeline.push({ at: H(ev.at), action: "cancel-B-late-reservation", detail: `delivered=${r.delivered}` });
        break;
      }
      case "new-window-accepted": {
        const w = service.acceptWindow("WIN-HT-C-REQ", { at: H(ev.at), comboId: "alt", actorRole: "energy_dispatcher" });
        w.span = [H(ev.span[0]), H(ev.span[1])];
        const r = service.createReservation({
          reservationId: "RSV-HT-C-NEW",
          comboId: "alt",
          zoneId: "C",
          span: [H(ev.span[0]), H(ev.span[1])],
          amount: 4,
          kind: "protected-reservation",
          windowId: w.id,
          at: H(ev.at),
          note: "B 保留取消后受理 C 新窗口",
        });
        timeline.push({ at: H(ev.at), action: "accept-C", span: ev.span, reservation: r.id });
        break;
      }
      default:
        timeline.push({ at: H(ev.at), action: ev.kind });
    }
  }

  // 收尾：C 在 [22,27] 内实际用热；补热源表遥测；核对到 30h。
  answers.complianceAfterSwitch = complianceSnapshot(service, H(19), [{ time: 19, note: "alt 回执后 A=6、B=4 均已交付" }]);
  zoneConsume(service, "C", 4, 24, "msg-handover-cons-C-24");
  service.completeWindow("WIN-HT-C-REQ", { at: H(27) });
  service.consumeReservation("RSV-HT-C-NEW", { at: H(27) });
  emitMeterHeat(ctx, [[18, 6.2, "msg-hm-ht-18"], [19, 4.1, "msg-hm-ht-19"], [24, 4.3, "msg-hm-ht-24"]]);
  service.clock.set(H(30));

  answers.arrangements = buildArrangementSummary(service);
  answers.timeline = timeline;
  answers.end = endState(service, H(30));
  answers.trialFailureContingency = trialFailureContingency(service);
  return { ...ctx, report: { ...answers, reportKind: "handover-branch-1" } };
}

// ---------------------------------------------------------------------------
// 分支二：等待原组合收尾，保留 base 直到 21h 边界，再切换 alt
// ---------------------------------------------------------------------------

export function runHoldBranch(options = {}) {
  const ctx = buildHandoverWorld(options);
  const { service } = ctx;
  const answers = { mode: "hold-original", title: "分支二：保留原组合 base 直到 A 窗口收尾，再边界切换" };
  const timeline = [];

  service.log("dispatch-arrangement", {
    at: H(16),
    actorRole: "energy_dispatcher",
    summary: "办理方式：保留原组合 base 直到 A 的 preferredSpan 结束（21h）；B 已确认后段 [21,26] 占用 alt；C 新窗口等待前笔实办交还",
    details: { mode: "hold-original", wrapAt: H(21), heldReservation: "RSV-HT-B-LATE" },
  });
  timeline.push({ at: H(16), action: "choose-hold-original", detail: "expected=actual=base" });

  for (const ev of ctx.scenario.branches[1]) {
    service.clock.set(H(ev.at));
    switch (ev.kind) {
      case "defer-accepted": {
        const d = service.acceptDeferral({
          commitmentId: "CM-B",
          newSpan: [H(ev.span[0]), H(ev.span[1])],
          confirmedBy: "B 区用热方代表（合成确认）",
          at: H(ev.at),
          reason: "B 可延期需求确认到后段窗口",
          actorRole: "energy_dispatcher",
        });
        timeline.push({ at: H(ev.at), action: "defer-B-accepted", span: ev.span, deferralId: d.id });
        answers.complianceAtDecision = complianceSnapshot(service, H(17), [{ time: 17, note: "B 延期已确认；A 仍由 base 实际保障" }]);
        break;
      }
      case "consumption-observed":
        zoneConsume(service, ev.area, ev.amount, ev.at, `msg-handover-cons-${ev.area}-${ev.at}`);
        timeline.push({ at: H(ev.at), action: "consumption", zone: ev.area, amount: ev.amount });
        break;
      case "replacement-window-held":
        service.holdReplacementForZone({ zoneId: ev.area, at: H(ev.at), reason: "B 后段 [21,26] 已确认，继续占用 alt，等待 base 收尾" });
        timeline.push({ at: H(ev.at), action: "hold-B-late-reservation" });
        break;
      case "device-ack": {
        // 21h 到达收尾边界：先办理下发（后台期望 alt），再处理现场回执。
        service.issueCombination({
          controllerId: "CTRL-HT",
          comboId: ev.configuration,
          at: H(ev.at),
          actorRole: "energy_dispatcher",
          reason: "A 已在 base 收尾并交付 6；B 后段窗口 [21,26] 开始，边界切换 alt",
          mode: "boundary-switch",
        });
        service.applyControllerAck({ controllerId: "CTRL-HT", comboId: ev.configuration, at: H(ev.at), messageId: `msg-handover-${ev.kind}-${ev.at}` });
        timeline.push({ at: H(ev.at), action: "issue+ack-alt-at-wrap", detail: "actual=alt" });
        break;
      }
      case "consumption-observed-b":
        break;
      case "new-window-deferred-accepted": {
        const w = service.createWindow({
          windowId: "WIN-HT-C-DEF",
          zoneId: "C",
          span: [H(ev.span[0]), H(ev.span[1])],
          kind: "deferred",
          requestedAmount: 4,
          status: "accepted",
          comboId: "alt",
          at: H(ev.at),
          note: "B 后段保留占用 alt 至 26h，C 顺延至 [26,30]",
        });
        service.createReservation({
          reservationId: "RSV-HT-C-DEF",
          comboId: "alt",
          zoneId: "C",
          span: [H(ev.span[0]), H(ev.span[1])],
          amount: 4,
          kind: "protected-reservation",
          windowId: w.id,
          at: H(ev.at),
        });
        const req = service.windows.get("WIN-HT-C-REQ");
        if (req) req.status = "deferred";
        timeline.push({ at: H(ev.at), action: "accept-C-deferred", span: ev.span });
        break;
      }
      default:
        timeline.push({ at: H(ev.at), action: ev.kind });
    }
    // 分支事件里 B 的第二条 consumption（at22）在 JSON 中与 A 的同 kind，已由上面 consumption 分支处理。
  }

  // B 在 22h 的 4 单位交付（branches[1] 中 kind=consumption-observed area=B at=22）。
  // 上面的循环已按通用 consumption 处理；这里核销 B 后段预留。
  const bDelivered = service.deliveries.filter((d) => d.zoneId === "B").reduce((s, d) => s + d.amount, 0);
  if (bDelivered >= 4) service.consumeReservation("RSV-HT-B-LATE", { at: H(22) });
  answers.complianceAfterSwitch = complianceSnapshot(service, H(22), [{ time: 22, note: "21h 边界切 alt；B 在延期窗口内交付 4" }]);

  zoneConsume(service, "C", 4, 28, "msg-handover-cons-C-28");
  service.completeWindow("WIN-HT-C-DEF", { at: H(30) });
  service.consumeReservation("RSV-HT-C-DEF", { at: H(30) });
  emitMeterHeat(ctx, [[18, 6.2, "msg-hm-ht-18"], [22, 4.0, "msg-hm-ht-22"], [28, 4.2, "msg-hm-ht-28"]]);
  service.clock.set(H(30));

  answers.arrangements = buildArrangementSummary(service);
  answers.timeline = timeline;
  answers.end = endState(service, H(30));
  answers.trialFailureContingency = trialFailureContingency(service);
  return { ...ctx, report: { ...answers, reportKind: "handover-branch-2" } };
}

// ---------------------------------------------------------------------------
// 变体：alt 实测/试运转失败 → 受限范围 + 下一窗口调度与恢复
// ---------------------------------------------------------------------------

export function runFailureBranch(options = {}) {
  const ctx = buildHandoverWorld({ ...options, altTestStatus: "failed" });
  const { service } = ctx;
  const answers = { mode: "trial-failure-recovery", title: "变体：替代组合试运转失败后的受限办理与下一窗口恢复" };
  const timeline = [];

  // 17h：失败事实已在 before 的 alternate-test 中入账；alt 不可下发，actual 仍是 base。
  service.clock.set(H(17));
  const altEvalAt17 = evaluateCombo(service, service.combos.get("alt"), H(17));
  timeline.push({ at: H(17), action: "alt-test-failed", detail: { physicallyFeasible: altEvalAt17.physicallyFeasible, blockers: altEvalAt17.blockers } });

  // 维护工单：alt 试运转失败处置（与 HP-HT-2 清洗工单并行）。
  const woAlt = service.openWorkOrder({
    workOrderId: "WO-HT-ALT-TRIAL",
    type: "trial_run",
    title: "alt 替代配置试运转失败复查与重试",
    targetDeviceIds: ["HP-HT-1", "PP-HT-1", "ET-HT-1"],
    loopId: "LOOP-HT",
    controllerId: "CTRL-HT",
    targetComboId: "alt",
    actorId: "operator-ht-1",
    actorRole: "maintenance_operator",
    reason: "alt 试运转保护动作跳闸，禁止切组合",
    at: H(17),
  });
  service.recordTrial({ workOrderId: woAlt.id, configurationId: "alt", result: "failed", at: H(17), evidence: { code: "protection-trip", note: "试运转中保护跳闸" } });

  // 系统保存受限范围：只保 A 的独立最低；B 原后段安排无法兑现但承诺不取消。
  const restriction = service.declareRestriction({
    restrictionId: "RS-HT-FAIL-01",
    at: H(17),
    reason: "新检测/试运转使 alt 不合格：当前真实有效组合 base 能力 6 仅够守住有独立保证的 A（最低 6）；B（最低 4、可延期但须确认）的 [21,26] alt 后段无法按原安排执行",
    preservedMinimums: [
      { commitmentId: "CM-A", zoneId: "A", amount: 6, basis: "actual=base，effectiveCapacity=6，allows=[A]，且有 separate-continued-area 声明" },
    ],
    restrictedZones: [
      { zoneId: "B", commitmentId: "CM-B", remaining: 4, arrangement: "承诺保留；原 [21,26] alt 预留暂停，等待恢复条件后在下一窗口重新确认" },
      { zoneId: "C", requestWindowId: "WIN-HT-C-REQ", arrangement: "新申请排队，等待前笔实办与 alt 恢复" },
    ],
    recoveryConditions: [
      { id: "RC-1", description: "对应回路重新取样，介质检测结果在该回路与新时间区间内 pass" },
      { id: "RC-2", description: "alt 重新试运转合格，留存试运转证据" },
      { id: "RC-3", description: "完成 alt 控制配置确认（配置版本/哈希）" },
      { id: "RC-4", description: "收到控制器对 alt 的现场实际回执（device-ack）" },
      { id: "RC-5", description: "下一窗口容量核对通过，并取得 B 对新延期时段的确认" },
    ],
    relatedWindowIds: ["WIN-HT-B-LATE", "WIN-HT-C-REQ"],
    actorRole: "energy_dispatcher",
  });
  answers.complianceAtDecision = complianceSnapshot(service, H(17), [{ time: 17, note: "失败当刻：base 仅能覆盖 A=6；B 的 alt 后段不可用" }]);
  // 原 [21,26] alt 后段保留与 C 申请暂停，转入受限范围；后续以新窗口安排承接。
  service.setReservationStatus("RSV-HT-B-LATE", "cancelled", { at: H(17), reason: "alt 试运转失败，原后段保留暂停并纳入 RS-HT-FAIL-01" });
  service.setWindowStatus("WIN-HT-B-LATE", "restricted", { at: H(17), reason: "依赖 alt 的后段窗口因试运转失败受限" });
  service.setWindowStatus("WIN-HT-C-REQ", "deferred", { at: H(17), reason: "C 新申请排队，等待恢复与设备交还" });

  // A 仍由 base 实供。
  zoneConsume(service, "A", 6, 18, "msg-handover-cons-A-18-fail");
  timeline.push({ at: H(18), action: "A-delivered-on-base", amount: 6 });

  const nextAt17 = service.nextAdjustment(H(17), "CTRL-HT");
  answers.scopeAtFailure = {
    at: H(17),
    actualCombo: "base",
    expectedCombo: "base",
    actionableCombos: nextAt17.actionableCombos.map((c) => c.comboId),
    blockedCombos: nextAt17.blockedCombos,
    rules: nextAt17.rules,
  };

  // 恢复过程：23h 复查合格（新试运转证据）+ 控制配置确认。
  service.recordTrial({ workOrderId: woAlt.id, configurationId: "alt", result: "passed", at: H(23), evidence: { code: "retrial-pass", note: "整改后重试合格" } });
  service.confirmConfig(woAlt.id, { configurationId: "alt", at: H(23), confirmationRef: "CFG-HT-ALT-v2", configHash: "sha256:alt-v2", confirmedBy: "field-control-ht" });
  timeline.push({ at: H(23), action: "alt-retrial-passed+config-confirmed" });

  // 24h 下发并收到回执 → 实际切 alt（仍以回执为准）。
  service.issueCombination({ controllerId: "CTRL-HT", comboId: "alt", at: H(24), actorRole: "energy_dispatcher", reason: "恢复条件 RC-1..RC-3 满足，下发 alt 并等待回执", mode: "recovery-switch" });
  service.applyControllerAck({ controllerId: "CTRL-HT", comboId: "alt", at: H(24), messageId: "msg-handover-alt-ack-recovery-24" });
  timeline.push({ at: H(24), action: "issue+ack-alt-recovery" });

  // 下一窗口：B 确认新时段 [24,30]，C 顺延 [30,34]。
  const deferral = service.acceptDeferral({ commitmentId: "CM-B", newSpan: [H(24), H(30)], confirmedBy: "B 区用热方代表（恢复后重新确认）", at: H(24), reason: "试运转失败后改在下一窗口履约", actorRole: "energy_dispatcher" });
  service.createReservation({ reservationId: "RSV-HT-B-RECOVERY", comboId: "alt", zoneId: "B", span: [H(24), H(30)], amount: 4, kind: "protected-reservation", at: H(24) });
  zoneConsume(service, "B", 4, 25, "msg-handover-cons-B-25-fail");
  service.consumeReservation("RSV-HT-B-RECOVERY", { at: H(26) });
  timeline.push({ at: H(25), action: "B-delivered-in-next-window", amount: 4, deferralId: deferral.id });

  const cw = service.createWindow({ windowId: "WIN-HT-C-NEXT", zoneId: "C", span: [H(30), H(34)], kind: "deferred", requestedAmount: 4, status: "accepted", comboId: "alt", at: H(26), note: "B 下一窗口交还后 C 的下一可调窗口" });
  service.createReservation({ reservationId: "RSV-HT-C-NEXT", comboId: "alt", zoneId: "C", span: [H(30), H(34)], amount: 4, kind: "protected-reservation", windowId: cw.id, at: H(26) });
  zoneConsume(service, "C", 4, 32, "msg-handover-cons-C-32-fail");
  service.completeWindow("WIN-HT-C-NEXT", { at: H(34) });
  service.consumeReservation("RSV-HT-C-NEXT", { at: H(34) });

  service.resolveRestriction(restriction.id, { at: H(26), status: "resolved", resolution: "alt 恢复（重测+重试+配置确认+回执），B 在 [24,30] 实供 4，C 排入 [30,34]；受限范围留档", actorRole: "energy_dispatcher" });
  answers.complianceAfterSwitch = complianceSnapshot(service, H(26), [{ time: 26, note: "恢复后下一窗口 A/B 均已/将履约" }]);
  emitMeterHeat(ctx, [[18, 6.2, "msg-hm-ht-f18"], [25, 4.0, "msg-hm-ht-f25"], [32, 4.1, "msg-hm-ht-f32"]]);
  service.clock.set(H(34));

  answers.arrangements = buildArrangementSummary(service);
  answers.timeline = timeline;
  answers.end = endState(service, H(34));
  answers.restrictionAtFailure = restriction;
  answers.recoveryConditions = restriction.recoveryConditions;
  return { ...ctx, report: { ...answers, reportKind: "handover-failure" } };
}

// -- 报告辅助 ---------------------------------------------------------------

function complianceSnapshot(service, at, notes) {
  const report = service.fulfillment(at);
  return {
    at,
    notes,
    commitments: report.commitments.map((c) => ({
      commitmentId: c.commitmentId,
      zoneId: c.zoneId,
      zoneLabel: c.zoneLabel,
      independentGuarantee: c.independentGuarantee,
      deferrable: c.allowsDelayedAdd,
      minimum: c.minimumAmount,
      originalPeriod: c.originalPeriod.map(hh),
      duePeriod: c.duePeriod.map(hh),
      delivered: c.deliveredAmount,
      remaining: c.remainingAmount,
      status: c.status,
      actual: c.actualCoverage.map((a) => ({
        comboId: a.comboId,
        capacity: a.capacity,
        coversMinimum: a.coversMinimum,
        actualComboStillFeasible: a.actualComboStillFeasible,
        reasons: a.reasons,
      })),
      feasibleOptions: c.feasibleOptions.map((o) => ({ comboId: o.comboId, capacity: o.capacity })),
      blockedOptions: c.blockedOptions.map((o) => ({ comboId: o.comboId, reasons: o.reasons })),
    })),
  };
}

function buildArrangementSummary(service) {
  return {
    continuity: service.continuityDeclarations.map((c) => ({ zoneId: c.zoneId, comboId: c.comboId, at: c.at, statement: c.statement })),
    deferrals: [...service.deferrals.values()].map((d) => ({ id: d.id, zoneId: d.zoneId, originalSpan: d.originalSpan.map(hh), newSpan: d.newSpan.map(hh), confirmedBy: d.confirmedBy, status: d.status })),
    reservations: [...service.reservations.values()].map((r) => ({ id: r.id, zoneId: r.zoneId, comboId: r.comboId, span: r.span.map(hh), status: r.status })),
    windows: [...service.windows.values()].map((w) => ({ id: w.id, zoneId: w.zoneId, span: w.span.map(hh), kind: w.kind, status: w.status, comboId: w.comboId })),
    restrictions: [...service.restrictions.values()].map((r) => ({ id: r.id, status: r.status, reason: r.reason })),
    reconciliations: [...service.reconciliations.values()].map((r) => ({ id: r.id, status: r.status, decision: r.decision, expected: r.expected, reportedActual: r.reportedActual })),
  };
}

function endState(service, at) {
  const ful = service.fulfillment(at);
  const running = service.runningConfig("CTRL-HT", at)[0];
  return {
    at,
    expectedCombinationId: running.expectedCombinationId,
    actualCombinationId: running.actualCombinationId,
    distinct: running.expectedActualDistinct,
    commitments: ful.commitments.map((c) => ({ id: c.commitmentId, zone: c.zoneId, minimum: c.minimumAmount, delivered: c.deliveredAmount, status: c.status })),
    unfulfilled: ful.unfulfilled.map((c) => ({ commitmentId: c.commitmentId, zone: c.zoneId, remaining: c.remainingAmount })),
    activeRestrictions: ful.restrictions.filter((r) => r.status === "active").map((r) => r.id),
    meter: service.heatDelivered({ meterId: "HM-HT-1" }).meters[0]?.generations.map((g) => ({ id: g.generationId, total: g.totalDelivered, increments: g.incrementCount })) ?? [],
  };
}

// 试运转失败时的通用下一窗口调度口径（供两种成功分支的说明引用）。
function trialFailureContingency(service) {
  return {
    rule: "试运转失败 => 目标组合不得下发/不得计入实际；控制器继续执行最近回执的真实有效组合；仅在该组合能力与允许区域内安排下一窗口；受影响承诺不取消，落受限范围并登记恢复条件。",
    handoverCase: {
      retainedActual: "base（cap 6，仅允许 A）",
      immediatelyCoverable: ["CM-A 6"],
      mustWaitForRecovery: ["CM-B 4 的 alt 后段", "C 新窗口"],
      recoveryConditions: [
        "回路介质重新检测且在有效期内合格",
        "替代组合重新试运转合格并留证",
        "控制配置确认",
        "现场 device-ack 回执",
        "用热方对新延期时段确认",
      ],
    },
  };
}

// 文本报告（CLI 使用）。
export function formatHandoverReport(result) {
  const r = result.report;
  const lines = [];
  lines.push("=".repeat(78));
  lines.push(`交班办理回放：${r.title}`);
  lines.push(`场景文件：${HANDOVER_SCENARIO_PATH}`);
  lines.push("-".repeat(78));

  lines.push("【决策时刻的最低承诺可遵守性】");
  for (const snap of [r.complianceAtDecision, r.complianceAfterSwitch]) {
    lines.push(`  时刻 t=${hh(snap.at)}（${snap.notes.map((n) => n.note).join("；")}）`);
    for (const c of snap.commitments) {
      const actual = c.actual[0];
      lines.push(
        `    · ${c.commitmentId} 区域 ${c.zoneId}（${c.independentGuarantee ? "独立保证" : "可延期"}）最低 ${c.minimum}：` +
          `已交付 ${c.delivered}，状态 ${c.status}` +
          (actual ? `；当前实际组合 ${actual.comboId} 有效能力 ${actual.capacity}，覆盖最低=${actual.coversMinimum}` : ""),
      );
      const opts = c.feasibleOptions.map((o) => `${o.comboId}(${o.capacity})`).join(", ") || "无";
      lines.push(`      可覆盖选项：${opts}`);
    }
  }

  lines.push("【区域接收的新安排】");
  for (const d of r.arrangements.deferrals) {
    lines.push(`  · 延期 ${d.zoneId}：${d.originalSpan.join("~")} → ${d.newSpan.join("~")}，确认方=${d.confirmedBy}（记录 ${d.id}，与原履约台账分开）`);
  }
  for (const w of r.arrangements.windows) {
    lines.push(`  · 窗口 ${w.id} 区域=${w.zoneId ?? "多"} [${w.span.join("~")}] kind=${w.kind} status=${w.status} combo=${w.comboId ?? "-"}`);
  }
  for (const c of r.arrangements.continuity) {
    lines.push(`  · 连续保障声明：${c.zoneId} 在切换等待期由 ${c.comboId} 继续保障`);
  }
  for (const res of r.arrangements.reservations) {
    lines.push(`  · 预留 ${res.id} 区域 ${res.zoneId} 组合 ${res.comboId} [${res.span.join("~")}] → ${res.status}`);
  }

  if (r.mode === "trial-failure-recovery") {
    lines.push("【试运转失败当刻的下一可调范围】");
    lines.push(`  · 实际/期望均为 ${r.scopeAtFailure.actualCombo}；可下发组合：${r.scopeAtFailure.actionableCombos.join(", ")}`);
    for (const b of r.scopeAtFailure.blockedCombos) lines.push(`  · 阻断组合 ${b.comboId}：${b.reasons.join("；")}`);
    lines.push("  · 受限范围与恢复条件：");
    for (const rc of r.recoveryConditions) lines.push(`      ${rc.id} ${rc.description}`);
  } else {
    lines.push("【试运转失败后下一窗口的调度口径】");
    lines.push(`  ${r.trialFailureContingency.rule}`);
    lines.push(`  本场景对照：保留 ${r.trialFailureContingency.handoverCase.retainedActual}；当刻可守 ${r.trialFailureContingency.handoverCase.immediatelyCoverable.join("、")}；` +
      `需恢复后调度 ${r.trialFailureContingency.handoverCase.mustWaitForRecovery.join("、")}。`);
  }

  lines.push("【终态核对】");
  lines.push(`  t=${hh(r.end.at)} 期望=${r.end.expectedCombinationId} 实际=${r.end.actualCombinationId}（分离=${r.end.distinct}）`);
  for (const c of r.end.commitments) lines.push(`  · ${c.id} 区域 ${c.zone}：最低 ${c.minimum} 已交付 ${c.delivered} → ${c.status}`);
  lines.push(`  · 未兑现：${r.end.unfulfilled.length ? JSON.stringify(r.end.unfulfilled) : "无"}`);
  lines.push(`  · 活动受限范围：${r.end.activeRestrictions.length ? r.end.activeRestrictions.join(",") : "无（历史留档仍可查）"}`);
  for (const g of r.end.meter) lines.push(`  · 热量表代际 ${g.id}：累计 ${g.total}（${g.increments} 条增量）`);
  lines.push("=".repeat(78));
  return lines.join("\n");
}
