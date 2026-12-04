import test from "node:test";
import assert from "node:assert/strict";
import { EnergyService } from "../src/core/service.mjs";
import {
  ControllerSimulator,
  MeterSimulator,
  ZoneMeterSimulator,
  makeEnvelope,
  redeliver,
  deliverAll,
} from "../src/core/simulator.mjs";

function serviceWithSite() {
  const s = new EnergyService();
  s.registerLoop({ loopId: "L", siteId: "S", at: 0 });
  s.registerDevice({ deviceId: "HP", kind: "heat_pump", loopId: "L", siteId: "S", at: 0 });
  s.registerDevice({ deviceId: "PP", kind: "circulation_pump", loopId: "L", siteId: "S", at: 0 });
  s.registerDevice({ deviceId: "ET", kind: "energy_tower", loopId: "L", siteId: "S", at: 0 });
  s.registerMeter({ meterId: "HM", loopId: "L", siteId: "S", at: 0 });
  s.registerController({ controllerId: "CTRL", siteId: "S", at: 0, online: true });
  s.registerZone({ zoneId: "Z", acceptedMin: 4, preferredSpan: [0, 1000], at: 0 });
  s.signMinimumCommitment({ id: "CM-Z", zoneId: "Z", amount: 4, at: 0 });
  s.recordMediumTest({ loopId: "L", result: "pass", factor: 1, validFrom: 0, validUntil: 5000, at: 0 });
  s.defineCombination({ comboId: "c1", controllerId: "CTRL", loopId: "L", requiredDeviceIds: ["HP", "PP", "ET"], nominalCapacity: 8, allowsZoneIds: ["Z"], at: 0 });
  return s;
}

test("信封必须携带顶层 operation（回归：曾漏写导致入口拒绝）", () => {
  const env = makeEnvelope("heat_increment", { meterId: "M", amount: 1 }, { observedAt: 1 });
  assert.equal(env.operation, "heat_increment");
  assert.ok(env.envelopeId && env.messageId);
});

test("控制器模拟器：上线/回执/状态报告/本地调整经消息链路改变 actual 与核对", () => {
  const s = serviceWithSite();
  const ctrl = new ControllerSimulator("CTRL");
  s.issueCombination({ controllerId: "CTRL", comboId: "c1", at: 1 });

  const ack = ctrl.ackConfiguration("c1", 2, { messageId: "sim-ack-c1" });
  const r = s.ingestMessage(ack);
  assert.equal(r.accepted, true);
  assert.equal(s.controllers.get("CTRL").actualCombinationId, "c1");
  assert.equal(s.combos.get("c1").proof.ackedAt, 2);

  s.confirmEnvelope("CTRL", { allowedCombinationIds: ["c1"], setpointRange: [60, 100], allowedActions: ["setpoint"] }, { at: 3 });
  const adjEnv = ctrl.localAdjustment(4, { type: "setpoint", value: 90 });
  const adjResult = s.ingestMessage(adjEnv);
  assert.equal(adjResult.accepted, true);
  assert.equal(s.controllers.get("CTRL").localAdjustments.length, 1);

  const report = ctrl.stateReport(5, { actualCombinationId: "c1", adjustments: [{ id: "a1", at: 4, type: "setpoint", value: 90 }] });
  const rr = s.ingestMessage(report);
  assert.equal(rr.accepted, true);
  // 期望与实际一致时不产生冲突核对。
  assert.equal(rr.result.reconciliation, null);
});

test("计量模拟器：增量入账、复位开新代际、重发去重", () => {
  const s = serviceWithSite();
  const meter = new MeterSimulator("HM");
  const e1 = meter.increment(3, 10, { messageId: "sim-hm-1" });
  const e2 = meter.increment(2, 11, { messageId: "sim-hm-2" });
  const results = await_deliver(s, [e1, e2]);
  assert.equal(results[0].accepted, true);
  const gen1 = s.heatDelivered({ meterId: "HM" }).meters[0].generations[0];
  assert.equal(gen1.totalDelivered, 5);

  const resetEnv = meter.reset(12, { reason: "replaced", oldReading: 5, newInitialReading: 0, messageId: "sim-reset" });
  s.ingestMessage(resetEnv);
  const e3 = meter.increment(4, 13, { messageId: "sim-hm-3", deviceEpoch: "epoch-HM-g2" });
  s.ingestMessage(e3);
  const heat = s.heatDelivered({ meterId: "HM" }).meters[0].generations;
  assert.deepEqual(heat.map((g) => g.totalDelivered), [5, 4]);
  assert.equal(heat[1].epoch, "epoch-HM-g2");

  // 同一 messageId 经不同封装重发。
  const again = redeliver(e3, { receivedAt: 999 });
  const dup = s.ingestMessage(again);
  assert.equal(dup.duplicate, true);
  assert.equal(s.heatDelivered({ meterId: "HM" }).meters[0].generations[1].totalDelivered, 4);
});

test("区域表模拟器：用热观测归属承诺", () => {
  const s = serviceWithSite();
  const zm = new ZoneMeterSimulator();
  const env = zm.consumption("Z", 4, 7, { messageId: "sim-cons-z" });
  const r = s.ingestMessage(env);
  assert.equal(r.accepted, true);
  const ful = s.fulfillment(8);
  const cm = ful.commitments.find((c) => c.commitmentId === "CM-Z");
  assert.equal(cm.deliveredAmount, 4);
  assert.equal(cm.status, "fulfilled");
});

test("deliverAll 顺序投递并返回每条结果", async () => {
  const s = serviceWithSite();
  const meter = new MeterSimulator("HM");
  const out = await deliverAll(s, [
    meter.increment(1, 1, { messageId: "all-1" }),
    meter.increment(2, 2, { messageId: "all-2" }),
  ]);
  assert.equal(out.length, 2);
  assert.ok(out.every((r) => r.accepted));
  assert.equal(s.heatDelivered({ meterId: "HM" }).zoneDeliveredTotal ?? 0, 0);
});

// 测试内小助手（避免顶层 await 风格分歧）。
function await_deliver(service, envelopes) {
  return envelopes.map((env) => service.ingestMessage(env));
}
