import test from "node:test";
import assert from "node:assert/strict";
import {
  runSegmentedBranch,
  runHoldBranch,
  runFailureBranch,
  buildHandoverWorld,
  H,
} from "../src/core/handover.mjs";

test("分支一（分段切换）：16h 决策时 base 仅能守 A，alt 实测未回执不能改变实际", () => {
  // 共享 before 回放结束于 16h：alt 已实测但无回执，控制器实际仍是 base。
  const pre = buildHandoverWorld();
  assert.equal(pre.service.controllers.get("CTRL-HT").actualCombinationId, "base");
  assert.equal(pre.service.controllers.get("CTRL-HT").expectedCombinationId, "base");

  const r = runSegmentedBranch();
  const s = r.service;
  const at16 = r.report.complianceAtDecision;
  const a = at16.commitments.find((c) => c.zoneId === "A");
  const b = at16.commitments.find((c) => c.zoneId === "B");
  assert.equal(a.actual[0].comboId, "base");
  assert.equal(a.actual[0].coversMinimum, true, "base 能力 6 应覆盖 A 最低 6");
  assert.equal(b.actual[0].coversMinimum, false, "base 不允许 B 且能力被 A 占满");
  assert.ok(b.feasibleOptions.some((o) => o.comboId === "alt" && o.capacity === 10));

  // 分支一办理在 16h 先行下发 alt 期望（完整回放终态 expected/actual 均为 alt）。
  const ctrl = s.controllers.get("CTRL-HT");
  assert.equal(ctrl.expectedCombinationId, "alt");
  assert.equal(ctrl.actualCombinationId, "alt");
  // 切换计划的回执边界在 17h。
  const plan = [...s.plans.values()].find((p) => p.toComboId === "alt" && p.mode === "segmented-switch");
  assert.ok(plan);
  assert.equal(plan.ackedAt, H(17));
  // 旧铭牌组合在 HP-HT-2 隔离后必须不可下发。
  const nameplate = s.availableCombinations(H(16)).find((c) => c.comboId === "nameplate-full");
  assert.equal(nameplate.switchIssuable, false);
  assert.ok(nameplate.blockers.some((x) => x.includes("隔离")));
});

test("分支一：17h 回执后 alt 成为实际，A/B 均交付，B 后段保留在实供后才取消", () => {
  const r = runSegmentedBranch();
  const s = r.service;
  assert.equal(s.controllers.get("CTRL-HT").actualCombinationId, "alt");
  assert.equal(r.report.end.unfulfilled.length, 0);
  const cmA = s.commitments.get("CM-A");
  const cmB = s.commitments.get("CM-B");
  assert.equal(cmA && s.deliveries.filter((d) => d.zoneId === "A").reduce((x, d) => x + d.amount, 0), 6);
  assert.equal(s.deliveries.filter((d) => d.zoneId === "B").reduce((x, d) => x + d.amount, 0), 4);
  assert.equal(s.reservations.get("RSV-HT-B-LATE").status, "cancelled");
  assert.equal(s.windows.get("WIN-HT-C-REQ").status, "completed");
  // 计量代际只有一代且三条增量入账 14.6。
  const heat = s.heatDelivered({ meterId: "HM-HT-1" });
  assert.equal(heat.meters[0].generations[0].totalDelivered, 14.6);
});

test("取消 B 后段保留有硬门槛：未收到替代回执/未实供时拒绝取消", () => {
  const ctx = buildHandoverWorld();
  const s = ctx.service;
  // buildHandoverWorld 已回放 before 到 16h：alt 已实测但无回执，B 无交付。
  assert.throws(
    () => s.cancelReplacementForZone({ zoneId: "B", at: H(17) }),
    (e) => e.code === "BLOCKED" && /回执/.test(e.message),
  );
  // 模拟 17h 回执但 B 尚未用热：仍拒绝。
  s.applyControllerAck({ controllerId: "CTRL-HT", comboId: "alt", at: H(17), messageId: "test-ack" });
  assert.throws(
    () => s.cancelReplacementForZone({ zoneId: "B", at: H(18) }),
    (e) => e.code === "BLOCKED" && /交付/.test(e.message),
  );
  // B 实供 4 后允许取消。
  s.recordZoneConsumption({ zoneId: "B", amount: 4, at: H(19), messageId: "test-b-cons" });
  const out = s.cancelReplacementForZone({ zoneId: "B", at: H(20) });
  assert.equal(out.reservation.status, "cancelled");
});

test("分支二（保留原组合收尾）：B 延期与原承诺分账，21h 边界才切 alt，C 顺延 [26,30]", () => {
  const r = runHoldBranch();
  const s = r.service;
  const at17 = r.report.complianceAtDecision;
  const b = at17.commitments.find((c) => c.zoneId === "B");
  assert.equal(b.status, "deferred_confirmed");
  assert.deepEqual(b.originalPeriod, ["14h", "21h"]);
  assert.deepEqual(b.duePeriod, ["21h", "26h"]);

  // 原始最低时段不可被延期覆盖；当前履约时段指向新窗口。
  const cmB = s.commitments.get("CM-B");
  assert.deepEqual(cmB.period, [14 * 60, 21 * 60]);
  assert.deepEqual(cmB.currentPeriod, [21 * 60, 26 * 60]);

  const deferral = [...s.deferrals.values()][0];
  assert.equal(deferral.commitmentId, "CM-B");
  assert.deepEqual(deferral.newSpan, [21 * 60, 26 * 60]);
  // 切换只发生在 21h：账本中 alt 下发与回执都在 H(21)。
  const altIssue = s.ledger.filter((e) => e.kind === "combination-issued" && e.details?.expected === "alt");
  assert.equal(altIssue.length, 1);
  assert.equal(altIssue[0].at, H(21));
  const altAck = s.ledger.filter((e) => e.kind === "configuration-applied" && e.details?.comboId === "alt");
  assert.equal(altAck.length, 1);
  assert.equal(altAck[0].at, H(21));
  // C 的新窗口被顺延到 B 后段结束之后。
  assert.deepEqual(s.windows.get("WIN-HT-C-DEF").span, [26 * 60, 30 * 60]);
  assert.equal(s.reservations.get("RSV-HT-B-LATE").status, "consumed");
  assert.equal(r.report.end.unfulfilled.length, 0);
});

test("失败变体：17h 仅 base 可调度并保存受限范围；恢复后下一窗口全部履约", () => {
  const r = runFailureBranch();
  const s = r.service;
  assert.deepEqual(r.report.scopeAtFailure.actionableCombos, ["base"]);
  const altBlocked = r.report.scopeAtFailure.blockedCombos.find((c) => c.comboId === "alt");
  assert.ok(altBlocked.reasons.some((x) => x.includes("失败")));
  const rs = s.restrictions.get("RS-HT-FAIL-01");
  assert.equal(rs.status === "active" || rs.status === "resolved", true);
  assert.equal(rs.recoveryConditions.length, 5);
  // 失败当刻的历史评估中 alt 不可用（时间点感知）。
  const altAt17 = s.availableCombinations(H(17)).find((c) => c.comboId === "alt");
  assert.equal(altAt17.switchIssuable, false);
  // 恢复路径完成后终态。
  assert.equal(s.controllers.get("CTRL-HT").actualCombinationId, "alt");
  assert.equal(s.restrictions.get("RS-HT-FAIL-01").status, "resolved");
  assert.equal(r.report.end.unfulfilled.length, 0);
  assert.equal(s.commitments.get("CM-B").deliveredAmount ?? s.deliveries.filter((d) => d.zoneId === "B").reduce((x, d) => x + d.amount, 0), 4);
});

test("同一 messageId 经不同封装重放只产生一份设备事实", () => {
  const ctx = buildHandoverWorld();
  const s = ctx.service;
  const env1 = ctx.meter.increment(1, H(18), { messageId: "dup-heat-1" });
  const r1 = s.ingestMessage(env1);
  const env2 = { ...env1, envelopeId: "env-redeliver-x", receivedAt: H(18) + 30 };
  const r2 = s.ingestMessage(env2);
  assert.equal(r1.accepted, true);
  assert.equal(r2.duplicate, true);
  const gen = s.heatDelivered({ meterId: "HM-HT-1" }).meters[0].generations[0];
  assert.equal(gen.totalDelivered, 1);
  assert.equal(gen.incrementCount, 1);
});
