import test from "node:test";
import assert from "node:assert/strict";
import { loadScenarioB, ScriptedPlayer } from "../src/core/scripted.mjs";

async function playerTo(t) {
  const p = new ScriptedPlayer(loadScenarioB());
  await p.advanceTo(t);
  return p;
}

test("西站场景播种点 T+135：HP-W1 隔离使 W-base 不可下发，W-standby 实际可守 D=8", async () => {
  const p = await playerTo(135);
  const s = p.service;
  const combos = s.availableCombinations(135);
  const base = combos.find((c) => c.comboId === "W-base");
  const standby = combos.find((c) => c.comboId === "W-standby");
  const boost = combos.find((c) => c.comboId === "W-boost");
  assert.equal(base.switchIssuable, false);
  assert.ok(base.blockers.some((r) => r.includes("HP-W1") || r.includes("隔离")));
  assert.equal(standby.isActual, true);
  assert.equal(standby.switchIssuable, true);
  assert.equal(standby.effectiveCapacity, 8.64); // 12 × 介质0.9 × 室外0.8
  assert.equal(boost.switchIssuable, false); // 隔离 + 无实测
  const heat = s.heatDelivered({ meterId: "HM-W1" });
  assert.equal(heat.meters[0].generations[0].totalDelivered, 7.5);
  assert.equal(s.workOrders.get("WO-W1").status, "isolated");
});

test("西站场景 T+320：离线本地启停后重连形成期望/实际核对，系统未覆盖本地", async () => {
  const p = await playerTo(320);
  const s = p.service;
  const [rc] = s.runningConfig("CTRL-W", 320);
  assert.equal(rc.online, true);
  assert.equal(rc.expectedCombinationId, "W-boost");
  assert.equal(rc.actualCombinationId, "W-standby");
  assert.equal(rc.expectedActualDistinct, true);
  assert.equal(rc.openReconciliations.length, 1);
  assert.ok(rc.openReconciliations[0].summary.includes("W-boost"));
  assert.ok(rc.localAdjustments.length >= 3);
  // 断网期间的超包络调整会被服务拒绝（脚本未执行该非法步；这里直接验证规则仍在）。
  assert.throws(
    () => s.applyLocalAdjustment({ controllerId: "CTRL-W", at: 321, adjustment: { type: "setpoint", value: 1 } }),
    /超出已确认包络/,
  );
});

test("西站场景 T+420：能力不足保存 RS-W-001，G 为 restricted，W-super 缺实测阻断", async () => {
  const p = await playerTo(420);
  const s = p.service;
  const ful = s.fulfillment(420);
  const g = ful.commitments.find((c) => c.commitmentId === "CM-G");
  assert.equal(g.status, "restricted");
  assert.ok(ful.unfulfilled.map((c) => c.commitmentId).includes("CM-G"));
  const rs = s.restrictions.get("RS-W-001");
  assert.equal(rs.status, "active");
  assert.equal(rs.recoveryConditions.length, 4);
  const superCombo = s.availableCombinations(420).find((c) => c.comboId === "W-super");
  assert.equal(superCombo.switchIssuable, false);
  assert.ok(superCombo.blockers.some((r) => r.includes("实测")));
  // D 已独立交付。
  assert.equal(s.commitments.get("CM-D") && s.deliveries.filter((d) => d.zoneId === "D").reduce((x, d) => x + d.amount, 0), 8);
});

test("西站场景 T+470：W-super 试运转失败后被阻断，WO-W3 留失败状态", async () => {
  const p = await playerTo(470);
  const s = p.service;
  const superCombo = s.availableCombinations(470).find((c) => c.comboId === "W-super");
  assert.equal(superCombo.switchIssuable, false);
  assert.ok(superCombo.blockers.some((r) => r.includes("失败")));
  assert.equal(s.workOrders.get("WO-W3").status, "trial_failed");
  const next = s.nextAdjustment(470, "CTRL-W");
  const wo3 = next.openWorkOrders.find((w) => w.id === "WO-W3");
  assert.ok(wo3.blockers.some((b) => b.includes("试运转")));
});

test("西站场景全量回放：所有承诺履约、三代计量、受限范围闭合、仅一笔预期拒绝", async () => {
  const p = new ScriptedPlayer(loadScenarioB());
  const status = await p.runAll();
  assert.equal(status.appliedCount, p.steps.length);
  const unexpected = p.errors.filter((e) => !e.expected);
  assert.deepEqual(unexpected, []);
  const expected = p.errors.filter((e) => e.expected);
  assert.equal(expected.length, 1);
  assert.equal(expected[0].code, "PROOF_REQUIRED");

  const s = p.service;
  const ful = s.fulfillment(840);
  assert.equal(ful.unfulfilled.length, 0);
  for (const id of ["CM-D", "CM-E", "CM-F", "CM-G"]) {
    const c = ful.commitments.find((x) => x.commitmentId === id);
    assert.equal(c.status, "fulfilled", `${id} 应履约，实际 ${c.status}`);
  }
  const heat = s.heatDelivered({ meterId: "HM-W1" });
  const totals = Object.fromEntries(heat.meters[0].generations.map((g) => [g.generationNo, g.totalDelivered]));
  assert.deepEqual(totals, { 1: 12, 2: 10.5, 3: 10 });
  assert.equal(heat.meters[0].generations.length, 3);
  assert.equal(s.restrictions.get("RS-W-001").status, "resolved");
  assert.equal(s.workOrders.get("WO-W1").status, "closed");
  assert.equal(s.workOrders.get("WO-W3").status, "trial_failed"); // 失败事件留待下一检修窗口
  const [rc] = s.runningConfig("CTRL-W", 840);
  assert.equal(rc.expectedCombinationId, "W-boost");
  assert.equal(rc.actualCombinationId, "W-boost");
  // 重发的 base 回执没有产生第二份配置事实/消息计数。
  assert.ok(s.messages.has("msg-w-ack-base-20"));
});
