// 策略评估层：所有“能不能、守不守得住、下一次能调什么”的判定集中在这里，
// 服务层与 HTTP/CLI 都调用同一套规则，避免后台期望与设备实际各算各的。
import { round2, spanContains, spansOverlap, spanEnd } from "./kernel.mjs";

export const DEVICE_KINDS = ["heat_pump", "circulation_pump", "energy_tower", "heat_meter", "controller"];
export const QUALIFIED = "qualified";

// ---------------------------------------------------------------------------
// 设备独立运行资格
// ---------------------------------------------------------------------------

export function isolationActiveAt(device, t) {
  return (device.isolations ?? []).some(
    (iso) => Number(iso.at) <= t && (iso.releasedAt == null || Number(iso.releasedAt) > t),
  );
}

export function deviceEligibility(service, deviceId, t) {
  const device = service.devices.get(deviceId);
  if (!device) {
    return { eligible: false, deviceId, reasons: [`设备未登记：${deviceId}`] };
  }
  const reasons = [];
  if (device.qualificationStatus && device.qualificationStatus !== QUALIFIED) {
    reasons.push(`运行资格状态为 ${device.qualificationStatus}`);
  }
  if (device.status === "revoked") reasons.push("设备资格已吊销");
  if (isolationActiveAt(device, t)) {
    const iso = (device.isolations ?? []).find(
      (i) => Number(i.at) <= t && (i.releasedAt == null || Number(i.releasedAt) > t),
    );
    reasons.push(`设备处于隔离中（工单 ${iso?.workOrderId ?? "?"}）`);
  }
  if (device.status === "isolated" && !reasons.some((r) => r.includes("隔离"))) {
    reasons.push("设备状态为 isolated");
  }
  return {
    eligible: reasons.length === 0,
    deviceId,
    kind: device.kind,
    label: device.label,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// 介质检测结果：只在对应回路 + 时间区间内有效
// ---------------------------------------------------------------------------

export function mediumTestsForLoop(service, loopId) {
  return service.mediumTests.filter((m) => m.loopId === loopId).sort((a, b) => a.validFrom - b.validFrom);
}

export function activeMediumTest(service, loopId, t) {
  const effective = mediumTestsForLoop(service, loopId).filter(
    (m) => m.result === "pass" && Number(m.validFrom) <= t && t < Number(m.validUntil),
  );
  return effective.sort((a, b) => b.validFrom - a.validFrom)[0] ?? null;
}

export function latestMediumTest(service, loopId) {
  const list = mediumTestsForLoop(service, loopId);
  return list[list.length - 1] ?? null;
}

// ---------------------------------------------------------------------------
// 室外换热能力
// ---------------------------------------------------------------------------

export function outdoorFactorAt(service, siteId, t) {
  // 取观察时间不晚于 t 的最新一条室外遥测；没有遥测时按额定 1.0。
  const history = service.outdoorHistory
    .filter((r) => r.siteId === siteId && Number(r.at) <= t)
    .sort((a, b) => a.at - b.at);
  const reading = history[history.length - 1];
  return reading ? { factor: Number(reading.towerFactor ?? 1), reading } : { factor: 1, reading: null };
}

// ---------------------------------------------------------------------------
// 运行组合评估
// ---------------------------------------------------------------------------

export function evaluateCombo(service, combo, t) {
  const reasons = [];
  const deviceStates = combo.requiredDeviceIds.map((deviceId) => deviceEligibility(service, deviceId, t));
  for (const state of deviceStates) if (!state.eligible) reasons.push(...state.reasons);

  if (combo.earliestAt != null && t < Number(combo.earliestAt)) {
    reasons.push(`组合最早可用时间未到（earliestAt=${combo.earliestAt}）`);
  }

  const loop = service.loops.get(combo.loopId);
  const siteId = combo.siteId ?? loop?.siteId;
  const medium = activeMediumTest(service, combo.loopId, t);
  if (!medium) {
    reasons.push(`回路 ${combo.loopId} 在 ${t} 时刻没有有效（pass 且在有效期内）的介质检测结果`);
  }
  const { factor: outdoorFactor, reading: outdoor } = outdoorFactorAt(service, siteId, t);
  const mediumFactor = medium?.factor ?? 0;
  if (medium && medium.result !== "pass") reasons.push(`介质检测结果为 ${medium.result}`);

  const testedAt = combo.proof?.testedAt != null ? Number(combo.proof.testedAt) : null;
  const ackedAt = combo.proof?.ackedAt != null ? Number(combo.proof.ackedAt) : null;
  const failedAt = combo.proof?.failedAt != null ? Number(combo.proof.failedAt) : null;
  // 证据按时间点生效：回看历史 t 时，晚于 t 的证据/回执不计入。
  const testPassed = testedAt != null && testedAt <= t && combo.proof.testResult !== "failed";
  const testFailed =
    combo.proof?.testResult === "failed" && (failedAt != null ? failedAt <= t : testedAt != null && testedAt <= t);
  const acked = ackedAt != null && ackedAt <= t;
  if (combo.requiresProof && combo.requiresProof.includes("tested")) {
    if (testFailed) reasons.push("替代组合实测/试运转结论为失败");
    else if (!testPassed) reasons.push("缺少合格的实测/试运转证据（tested）");
  }
  if (combo.requiresProof && combo.requiresProof.includes("ack") && !acked) {
    // 回执是“切换完成”的条件，不是发起下发的前置；这里仅作为完成度标记。
    reasons.push("尚未收到该组合在当前时刻前的现场实际回执（device-ack）");
  }

  const nominalCapacity = Number(combo.nominalCapacity ?? 0);
  const effectiveCapacity = round2(nominalCapacity * mediumFactor * outdoorFactor);
  // 物理可用：设备资格 + 时间窗 + 有效介质 + 实测证据。
  // 现场回执缺失只表示“切换尚未完成”，不阻断下发；回执到达后 actual 才改变。
  const hardReasons = reasons.filter((r) => !r.includes("现场实际回执"));
  const physicallyFeasible = hardReasons.length === 0 && effectiveCapacity > 0;
  const proofComplete =
    !combo.requiresProof ||
    (combo.requiresProof.includes("tested") ? testPassed : true) &&
      (combo.requiresProof.includes("ack") ? acked : true);

  return {
    comboId: combo.id,
    label: combo.label,
    at: t,
    nominalCapacity,
    mediumFactor: round2(mediumFactor),
    outdoorFactor: round2(outdoorFactor),
    effectiveCapacity,
    mediumTestId: medium?.id ?? null,
    outdoorAt: outdoor?.at ?? null,
    deviceStates,
    physicallyFeasible,
    switchIssuable: physicallyFeasible,
    proof: { tested: testPassed, testFailed, acked, proofComplete },
    reasons,
    blockers: hardReasons,
    ackBlocker: reasons.filter((r) => r.includes("现场实际回执")),
  };
}

export function listComboEvaluations(service, t) {
  return [...service.combos.values()].map((combo) => {
    const eval_ = evaluateCombo(service, combo, t);
    const controller = service.controllers.get(combo.controllerId);
    return {
      ...eval_,
      controllerId: combo.controllerId,
      allowsZoneIds: combo.allowsZoneIds ?? [],
      requiresProof: combo.requiresProof ?? null,
      isExpected: controller?.expectedCombinationId === combo.id,
      isActual: controller?.actualCombinationId === combo.id,
      controllerOnline: controller?.online ?? false,
    };
  });
}

export function comboCanServeZones(evaluation, zoneIds, load) {
  const notAllowed = (zoneIds ?? []).filter((z) => !(evaluation.allowsZoneIds ?? []).includes(z));
  if (notAllowed.length) return { ok: false, reasons: [`组合不允许服务区域：${notAllowed.join(",")}`] };
  if (evaluation.effectiveCapacity + 1e-9 < Number(load)) {
    return { ok: false, reasons: [`有效能力 ${evaluation.effectiveCapacity} < 所需负荷 ${round2(load)}`] };
  }
  return { ok: true, reasons: [] };
}

// ---------------------------------------------------------------------------
// 承诺覆盖核对
// ---------------------------------------------------------------------------

export function commitmentDuePeriod(commitment) {
  return commitment.currentPeriod ?? commitment.period;
}

export function deliveredForCommitment(service, commitment) {
  // 交付记录按 zone 归集；在承诺存在延期安排时，仍归到同一承诺，不另起台账。
  return round2(
    service.deliveries
      .filter((d) => d.zoneId === commitment.zoneId && d.attributedCommitmentId === commitment.id)
      .reduce((sum, d) => sum + Number(d.amount), 0),
  );
}

export function evaluateCommitment(service, commitment, t) {
  const zone = service.zones.get(commitment.zoneId);
  const delivered = deliveredForCommitment(service, commitment);
  const remaining = round2(Math.max(0, Number(commitment.amount) - delivered));
  const period = commitmentDuePeriod(commitment);
  const inPeriod = spanContains(period, t);
  let status = commitment.status;
  if (delivered + 1e-9 >= Number(commitment.amount)) status = "fulfilled";
  else if (delivered > 0) status = "partially_delivered";
  else if (commitment.restrictionId) status = "restricted";
  else if (commitment.deferralId) status = "deferred_confirmed";
  else if (t > Number(period[1])) status = "overdue";

  const actualCoverage = [];
  const optionCoverage = [];
  for (const controller of service.controllers.values()) {
    if (controller.actualCombinationId) {
      const combo = service.combos.get(controller.actualCombinationId);
      if (combo) {
        const ev = evaluateCombo(service, combo, t);
        const serve = comboCanServeZones({ ...ev, allowsZoneIds: combo.allowsZoneIds ?? [] }, [commitment.zoneId], commitment.amount);
        actualCoverage.push({
          controllerId: controller.controllerId,
          comboId: combo.id,
          capacity: ev.effectiveCapacity,
          zoneAllowed: (combo.allowsZoneIds ?? []).includes(commitment.zoneId),
          coversMinimum: serve.ok,
          reasons: serve.reasons,
          actualComboStillFeasible: ev.physicallyFeasible,
        });
      }
    }
  }
  for (const ev of listComboEvaluations(service, t)) {
    const serve = comboCanServeZones(ev, [commitment.zoneId], commitment.amount);
    optionCoverage.push({
      comboId: ev.comboId,
      capacity: ev.effectiveCapacity,
      physicallyFeasible: ev.physicallyFeasible,
      isActual: ev.isActual,
      coversMinimum: serve.ok && ev.physicallyFeasible,
      reasons: [...ev.blockers, ...serve.reasons],
    });
  }

  return {
    commitmentId: commitment.id,
    zoneId: commitment.zoneId,
    zoneLabel: zone?.label ?? commitment.zoneId,
    independentGuarantee: Boolean(zone?.independentGuarantee),
    allowsDelayedAdd: Boolean(zone?.allowsDelayedAdd),
    minimumAmount: commitment.amount,
    originalPeriod: commitment.period,
    duePeriod: period,
    inDuePeriod: inPeriod,
    signedAt: commitment.signedAt,
    deliveredAmount: delivered,
    remainingAmount: remaining,
    status,
    deferralId: commitment.deferralId ?? null,
    restrictionId: commitment.restrictionId ?? null,
    actualCoverage,
    feasibleOptions: optionCoverage.filter((o) => o.coversMinimum),
    blockedOptions: optionCoverage.filter((o) => !o.coversMinimum),
  };
}

export function fulfillmentReport(service, t = service.clock.now) {
  const commitments = [...service.commitments.values()].map((c) => evaluateCommitment(service, c, t));
  const windows = [...service.windows.values()].map((w) => ({ ...w }));
  const restrictions = [...service.restrictions.values()].map((r) => ({ ...r }));
  const unfulfilled = commitments.filter((c) => c.remainingAmount > 1e-9);
  return {
    at: t,
    commitments,
    windows,
    restrictions,
    unfulfilled,
    allFulfilled: unfulfilled.length === 0 && windows.every((w) => ["completed", "cancelled", "deferred-confirmed"].includes(w.status)),
  };
}

// ---------------------------------------------------------------------------
// 占用与“下一次可调整范围”
// ---------------------------------------------------------------------------

export function occupancyUntil(service, comboId, t) {
  // 硬占用：held 的保护预留、已接受窗口的预留段、已下发未收尾的切换段。
  let until = t;
  const holders = [];
  for (const r of service.reservations.values()) {
    if (r.comboId !== comboId) continue;
    if (["held", "consumed"].includes(r.status) && Number(r.span[1]) > t) {
      until = Math.max(until, spanEnd(r.span));
      holders.push({ kind: "reservation", id: r.id, zoneId: r.zoneId, span: r.span, status: r.status });
    }
  }
  for (const w of service.windows.values()) {
    if (w.comboId === comboId && ["accepted", "active"].includes(w.status) && Number(w.span[1]) > t) {
      until = Math.max(until, spanEnd(w.span));
      holders.push({ kind: "window", id: w.id, zoneId: w.zoneId, span: w.span, status: w.status });
    }
  }
  for (const plan of service.plans.values()) {
    for (const seg of plan.segments ?? []) {
      if (seg.comboId === comboId && seg.endAt != null && Number(seg.endAt) > t && seg.status !== "done") {
        until = Math.max(until, Number(seg.endAt));
        holders.push({ kind: "switch-segment", id: plan.id, span: [seg.startAt, seg.endAt], status: seg.status });
      }
    }
  }
  return { until: round2(until), holders };
}

export function recoveryBlockers(service, wo, t = service.clock.now) {
  const blockers = [];
  const considerations = [];
  if (!wo.trial || wo.trial.result !== "passed") {
    blockers.push("缺少合格的试运转证据（trial_run passed）");
  }
  if (!wo.configConfirmation) {
    blockers.push("缺少控制配置确认（configuration confirmation）");
  } else if (wo.targetComboId && wo.configConfirmation.configurationId !== wo.targetComboId) {
    blockers.push(
      `控制配置确认的是 ${wo.configConfirmation.configurationId}，工单目标组合为 ${wo.targetComboId}`,
    );
  }
  const activeWindows = [...service.windows.values()].filter(
    (w) => ["accepted", "active"].includes(w.status) && spanContains(w.span, t),
  );
  for (const w of activeWindows) {
    const involves =
      (wo.targetDeviceIds ?? []).some((d) => {
        const combo = service.combos.get(w.comboId);
        return combo?.requiredDeviceIds?.includes(d);
      }) || (wo.targetComboId && w.comboId === wo.targetComboId);
    if (involves) {
      considerations.push(
        `供热窗口 ${w.id}（区域 ${w.zoneId ?? "多区域"}，[${w.span}]）仍在执行；恢复后加入运行需要按分段切换或等到窗口边界，并取得现场回执`,
      );
    }
  }
  const openReconciliations = [...service.reconciliations.values()].filter(
    (r) => r.status === "conflict" && r.controllerId === wo.controllerId,
  );
  if (openReconciliations.length) {
    considerations.push(`控制器 ${wo.controllerId} 存在 ${openReconciliations.length} 笔未闭合的期望/实际核对`);
  }
  return { blockers, considerations, canRecover: blockers.length === 0 };
}

export function nextAdjustableScope(service, t = service.clock.now, controllerId = null) {
  const controllers = controllerId
    ? [service.controllers.get(controllerId)].filter(Boolean)
    : [...service.controllers.values()];
  const combos = listComboEvaluations(service, t);
  const actionable = combos.filter((c) => c.switchIssuable);
  const blocked = combos.filter((c) => !c.switchIssuable);
  const controllerScopes = controllers.map((c) => {
    const occ = {};
    for (const comboId of new Set([c.expectedCombinationId, c.actualCombinationId, ...(c.envelope?.allowedCombinationIds ?? [])].filter(Boolean))) {
      occ[comboId] = occupancyUntil(service, comboId, t);
    }
    return {
      controllerId: c.controllerId,
      siteId: c.siteId,
      online: c.online,
      lastSeenAt: c.lastSeenAt ?? null,
      expectedCombinationId: c.expectedCombinationId ?? null,
      actualCombinationId: c.actualCombinationId ?? null,
      expectedActualDistinct: c.expectedCombinationId !== c.actualCombinationId,
      safetyEnvelope: c.safetyEnvelope ?? null,
      pendingCommands: (c.pendingCommands ?? []).filter((cmd) => ["queued", "delivered"].includes(cmd.status)),
      openReconciliationIds: [...service.reconciliations.values()]
        .filter((r) => r.controllerId === c.controllerId && r.status === "conflict")
        .map((r) => r.id),
      occupancy: occ,
      adjustRule: c.online
        ? "链路在线：下发组合需实测证据；切换完成以现场回执为准"
        : "链路离线：仅可在已确认安全包络内做本地调整；后台期望只入队，不得覆盖控制器已完成的本地启停",
    };
  });

  const openWorkOrders = [...service.workOrders.values()]
    .filter((wo) => !["closed", "cancelled"].includes(wo.status))
    .map((wo) => ({
      id: wo.id,
      type: wo.type,
      status: wo.status,
      targetDeviceIds: wo.targetDeviceIds,
      ...recoveryBlockers(service, wo, t),
    }));

  const upcomingBoundaries = [...service.windows.values()]
    .filter((w) => Number(w.span[1]) > t)
    .map((w) => ({ id: w.id, zoneId: w.zoneId, span: w.span, status: w.status, comboId: w.comboId ?? null }))
    .sort((a, b) => a.span[0] - b.span[0]);

  const activeRestrictions = [...service.restrictions.values()]
    .filter((r) => r.status === "active")
    .map((r) => ({ id: r.id, reason: r.reason, recoveryConditions: r.recoveryConditions }));

  return {
    at: t,
    controllers: controllerScopes,
    actionableCombos: actionable.map((c) => ({
      comboId: c.comboId,
      label: c.label,
      effectiveCapacity: c.effectiveCapacity,
      isActual: c.isActual,
      isExpected: c.isExpected,
      proofComplete: c.proof.proofComplete,
    })),
    blockedCombos: blocked.map((c) => ({ comboId: c.comboId, reasons: c.blockers, earliestAt: c.earliestAt ?? null })),
    openWorkOrders,
    upcomingWindowBoundaries: upcomingBoundaries,
    activeRestrictions,
    rules: [
      "后台期望组合与设备实际组合分字段记录；只有现场回执能改变 actual。",
      "离线期间调整不得超出已确认安全包络，重连后先核对本地状态再决定是否重新下发。",
      "已生效最低承诺不得无痕取消；无法全覆盖时落受限范围并登记恢复条件。",
      "维护完工后须同时具备试运转合格证据、控制配置确认，并考虑执行中的供热窗口，设备才可重新加入组合。",
    ],
  };
}
