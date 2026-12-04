#!/usr/bin/env node
// 轻量冒烟：确认 handover-scenario.json 的三条办理路径都能跑通且关键不变量成立。
// 完整断言在 test/handover.test.mjs（npm test）。
import assert from "node:assert/strict";
import { runSegmentedBranch, runHoldBranch, runFailureBranch } from "../core/handover.mjs";

const b1 = runSegmentedBranch();
assert.equal(b1.service.controllers.get("CTRL-HT").actualCombinationId, "alt");
assert.equal(b1.report.end.unfulfilled.length, 0, "分支一终态不应有未兑现承诺");
assert.equal(b1.service.reservations.get("RSV-HT-B-LATE").status, "cancelled");

const b2 = runHoldBranch();
assert.equal(b2.service.controllers.get("CTRL-HT").actualCombinationId, "alt");
assert.equal(b2.report.end.unfulfilled.length, 0, "分支二终态不应有未兑现承诺");
assert.ok(b2.service.deferrals.get([...b2.service.deferrals.keys()][0]));
assert.equal(b2.service.windows.get("WIN-HT-C-DEF").span[0], 26 * 60);

const bf = runFailureBranch();
assert.equal(bf.service.controllers.get("CTRL-HT").actualCombinationId, "alt"); // 恢复后
assert.equal(bf.report.scopeAtFailure.actualCombo, "base");
assert.ok(bf.service.restrictions.get("RS-HT-FAIL-01"));

console.log("check:handover OK — 三条办理路径关键不变量成立");
