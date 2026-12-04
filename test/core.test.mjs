import test from "node:test";
import assert from "node:assert/strict";
import { EnergyService } from "../src/core/service.mjs";

function buildMinimalSite(options = {}) {
  const s = new EnergyService();
  s.registerLoop({ loopId: "L1", name: "回路一", siteId: "S1", at: 0 });
  s.registerDevice({ deviceId: "HP1", kind: "heat_pump", label: "1#热泵", ratedCapacity: 10, loopId: "L1", siteId: "S1", at: 0 });
  s.registerDevice({ deviceId: "HP2", kind: "heat_pump", label: "2#热泵", ratedCapacity: 10, loopId: "L1", siteId: "S1", at: 0 });
  s.registerDevice({ deviceId: "PP1", kind: "circulation_pump", label: "循环泵", loopId: "L1", siteId: "S1", at: 0 });
  s.registerDevice({ deviceId: "ET1", kind: "energy_tower", label: "能源塔", ratedCapacity: 12, loopId: "L1", siteId: "S1", at: 0 });
  s.registerMeter({ meterId: "M1", label: "热量表", loopId: "L1", siteId: "S1", at: 0 });
  s.registerController({ controllerId: "C1", siteId: "S1", at: 0, online: true });
  s.registerZone({ zoneId: "Z1", label: "区域一", acceptedMin: 6, preferredSpan: [0, 1000], at: 0 });
  s.signMinimumCommitment({ id: "CM-Z1", zoneId: "Z1", amount: 6, at: 0 });
  if (options.medium !== false) {
    s.recordMediumTest({ loopId: "L1", result: "pass", factor: 1, validFrom: 0, validUntil: 2000, at: 0, testId: "MT-1" });
  }
  s.defineCombination({
    comboId: "c1", label: "组合一", controllerId: "C1", loopId: "L1",
    requiredDeviceIds: ["HP1", "PP1", "ET1"], nominalCapacity: 10, allowsZoneIds: ["Z1"], at: 0,
  });
  s.defineCombination({
    comboId: "c2", label: "组合二（备用热泵）", controllerId: "C1", loopId: "L1",
    requiredDeviceIds: ["HP2", "PP1", "ET1"], nominalCapacity: 10, allowsZoneIds: ["Z1"], at: 0,
  });
  return s;
}

test("介质检测只在对应回路与有效期内有效", () => {
  const s = buildMinimalSite({ medium: false });
  let ev = s.availableCombinations(5).find((c) => c.comboId === "c1");
  assert.equal(ev.switchIssuable, false);
  assert.ok(ev.blockers.some((r) => r.includes("介质")));

  s.recordMediumTest({ loopId: "L1", result: "pass", factor: 0.8, validFrom: 10, validUntil: 20, at: 10, testId: "MT-window" });
  assert.equal(s.availableCombinations(5).find((c) => c.comboId === "c1").switchIssuable, false, "有效期开始前无效");
  const at10 = s.availableCombinations(10).find((c) => c.comboId === "c1");
  assert.equal(at10.switchIssuable, true);
  assert.equal(at10.effectiveCapacity, 8);
  assert.equal(s.availableCombinations(20).find((c) => c.comboId === "c1").switchIssuable, false, "半开区间右端点已过期");

  s.recordMediumTest({ loopId: "L1", result: "pass", factor: 1, validFrom: 20, validUntil: 30, at: 20, testId: "MT-next" });
  assert.equal(s.availableCombinations(25).find((c) => c.comboId === "c1").effectiveCapacity, 10);

  // 别的回路的检测不能救 L1。
  s.registerLoop({ loopId: "L2", at: 0 });
  s.recordMediumTest({ loopId: "L2", result: "pass", factor: 1, validFrom: 0, validUntil: 9999, at: 0 });
  assert.equal(s.availableCombinations(25).find((c) => c.comboId === "c1").mediumTestId, "MT-next");
});

test("每台设备独立资格：隔离 HP1 只阻断 c1，使用 HP2 的 c2 仍可守最低", () => {
  const s = buildMinimalSite();
  const wo = s.openWorkOrder({ workOrderId: "WO-ISO", type: "cleaning", targetDeviceIds: ["HP1"], at: 1, actorRole: "maintenance_operator" });
  const impact = s.isolateWorkOrder(wo.id, { deviceIds: ["HP1"], at: 2 }).impact;
  assert.ok(impact.blockedCombos.some((c) => c.comboId === "c1"));
  assert.ok(!impact.remainingCombos.some((c) => c.comboId === "c1"));
  assert.ok(impact.remainingCombos.some((c) => c.comboId === "c2"));
  const coverage = impact.minimumCoverage.find((m) => m.commitmentId === "CM-Z1");
  assert.equal(coverage.coverableByRemaining, true);
  assert.equal(coverage.bestRemainingCombo.comboId, "c2");
  const c1 = s.availableCombinations(3).find((c) => c.comboId === "c1");
  assert.equal(c1.switchIssuable, false);
  assert.ok(c1.blockers.some((r) => r.includes("HP1") || "隔离"));
  assert.equal(s.availableCombinations(3).find((c) => c.comboId === "c2").switchIssuable, true);
});

test("热量表更换/复位进入新计量代际，旧代际累计保留且 messageId 去重", () => {
  const s = buildMinimalSite();
  s.addHeatIncrement({ meterId: "M1", amount: 5, at: 1, messageId: "h1" });
  s.addHeatIncrement({ meterId: "M1", amount: 2, at: 2, messageId: "h2" });
  const rotated = s.resetMeter({ meterId: "M1", at: 3, reason: "replaced", oldReading: 7, newInitialReading: 0, messageId: "reset1" });
  assert.equal(rotated.previous.total, 7);
  assert.equal(rotated.generation.generationNo, 2);
  assert.equal(rotated.generation.epoch, "epoch-M1-g2");
  s.addHeatIncrement({ meterId: "M1", amount: 4, at: 4, messageId: "h3" });
  const dup = s.addHeatIncrement({ meterId: "M1", amount: 99, at: 4, messageId: "h3" });
  assert.equal(dup.duplicate, true);
  const heat = s.heatDelivered({ meterId: "M1" });
  const totals = heat.meters[0].generations.map((g) => [g.generationId, g.totalDelivered]);
  assert.deepEqual(totals, [
    ["GEN-M1-1", 7],
    ["GEN-M1-2", 4],
  ]);
});

test("离线时只在已确认安全包络内调整；期望/实际分离；重连核对不得覆盖本地事实", () => {
  const s = buildMinimalSite();
  s.issueCombination({ controllerId: "C1", comboId: "c1", at: 1 });
  s.applyControllerAck({ controllerId: "C1", comboId: "c1", at: 2, messageId: "ack-c1" });
  // 未确认包络时本地调整一律拒绝。
  assert.throws(() => s.applyLocalAdjustment({ controllerId: "C1", at: 3, adjustment: { type: "setpoint", value: 80 } }), /安全包络/);

  s.confirmEnvelope("C1", { allowedCombinationIds: ["c1"], setpointRange: [70, 100], allowedActions: ["setpoint", "pump-restart"] }, { at: 10 });
  s.setControllerLink("C1", false, { at: 20, reason: "断网" });

  assert.throws(
    () => s.applyLocalAdjustment({ controllerId: "C1", at: 21, adjustment: { type: "setpoint", value: 120 } }),
    (e) => e.code === "BLOCKED" && /超出已确认包络/.test(e.message),
  );
  assert.throws(
    () => s.applyLocalAdjustment({ controllerId: "C1", at: 21, adjustment: { type: "combination", comboId: "c2" } }),
    /不在安全包络允许列表/,
  );
  const adj = s.applyLocalAdjustment({ controllerId: "C1", at: 22, adjustment: { type: "setpoint", value: 88 } });
  assert.equal(adj.adjustment.value, 88);
  s.applyLocalAdjustment({ controllerId: "C1", at: 23, adjustment: { type: "device-action", action: "pump-restart", deviceId: "PP1" } });

  // 后台在离线期间下发 c2（已实测）：期望改变、命令入队、实际仍是 c1。
  s.recordTrial({ configurationId: "c2", result: "passed", at: 5, evidence: { note: "c2 实测合格" } });
  const issued = s.issueCombination({ controllerId: "C1", comboId: "c2", at: 25, reason: "离线期间后台新计划" });
  assert.equal(issued.command.status, "queued");
  const c = s.controllers.get("C1");
  assert.equal(c.expectedCombinationId, "c2");
  assert.equal(c.actualCombinationId, "c1");

  // 重连状态报告：本地实际 c1 + 已完成启停 → 产生冲突核对，系统不自动覆盖。
  const report = s.reportControllerState({
    controllerId: "C1", at: 30, actualCombinationId: "c1",
    adjustments: [{ id: "local-pump-30", at: 23, type: "device-action", action: "pump-restart" }],
  });
  assert.equal(report.reconciliation.status, "conflict");
  assert.equal(s.controllers.get("C1").actualCombinationId, "c1");
  assert.equal(s.controllers.get("C1").expectedCombinationId, "c2");

  // 显式承认本地事实：期望校正为 c1，异组合排队命令作废。
  s.resolveReconciliation(report.reconciliation.id, { decision: "adopt-actual", at: 31 });
  assert.equal(s.controllers.get("C1").expectedCombinationId, "c1");
  assert.ok(c.pendingCommands.find((cmd) => cmd.comboId === "c2" && cmd.status === "cancelled-after-reconciliation"));

  // 之后调度在线重新下发 c2 并收到回执，才真正切换。
  s.issueCombination({ controllerId: "C1", comboId: "c2", at: 32 });
  s.applyControllerAck({ controllerId: "C1", comboId: "c2", at: 33, messageId: "ack-c2" });
  assert.equal(s.controllers.get("C1").actualCombinationId, "c2");
  assert.equal(s.controllers.get("C1").expectedCombinationId, "c2");
});

test("维护恢复门槛：试运转失败/缺配置确认时不得恢复；齐备后解除隔离但不改实际组合", () => {
  const s = buildMinimalSite();
  const wo = s.openWorkOrder({ workOrderId: "WO-R", type: "cleaning", targetDeviceIds: ["HP1"], controllerId: "C1", targetComboId: "c1", at: 0, actorRole: "maintenance_operator" });
  s.isolateWorkOrder(wo.id, { at: 1 });
  assert.throws(() => s.recoverWorkOrder(wo.id, { at: 2 }), (e) => e.code === "BLOCKED");

  s.recordTrial({ workOrderId: wo.id, configurationId: "c1", result: "failed", at: 3, evidence: { code: "trip" } });
  assert.throws(() => s.recoverWorkOrder(wo.id, { at: 4 }), /试运转证据/);
  s.recordTrial({ workOrderId: wo.id, configurationId: "c1", result: "passed", at: 5 });
  assert.throws(() => s.recoverWorkOrder(wo.id, { at: 6 }), /控制配置确认/);

  s.confirmConfig(wo.id, { configurationId: "c1", at: 7, confirmationRef: "CFG-1" });
  const out = s.recoverWorkOrder(wo.id, { at: 8 });
  assert.equal(out.wo.status, "recovered");
  assert.equal(s.devices.get("HP1").status, "available");
  assert.equal(s.devices.get("HP1").isolations[0].active, false);
  // 恢复本身不切换实际组合（本最小世界控制器从未回执过 c1）。
  assert.equal(s.controllers.get("C1").actualCombinationId ?? null, null);
  // 工单未关闭前仍出现在下一可调范围的未闭环工单中。
  const next = s.nextAdjustment(9);
  assert.ok(next.openWorkOrders.some((w) => w.id === "WO-R"));
  s.closeWorkOrder(wo.id, { at: 10 });
  assert.ok(!s.nextAdjustment(11).openWorkOrders.some((w) => w.id === "WO-R"));
});

test("无法全覆盖时保存受限范围与恢复条件，并进入未兑现查询", () => {
  const s = buildMinimalSite();
  const rs = s.declareRestriction({
    restrictionId: "RS-1", at: 5, reason: "能力不足",
    preservedMinimums: [{ commitmentId: "CM-Z1", zoneId: "Z1", amount: 6, basis: "c1" }],
    restrictedZones: [{ zoneId: "Z1", commitmentId: "CM-Z1", remaining: 6 }],
    recoveryConditions: ["重测合格", "重试合格"],
  });
  const uf = s.fulfillment(5);
  assert.ok(uf.unfulfilled.some((c) => c.commitmentId === "CM-Z1"));
  assert.equal(uf.restrictions[0].status, "active");
  s.resolveRestriction(rs.id, { at: 20, resolution: "恢复" });
  assert.equal(s.restrictions.get("RS-1").status, "resolved");
});
