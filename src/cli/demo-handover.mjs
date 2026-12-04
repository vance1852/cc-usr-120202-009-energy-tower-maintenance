#!/usr/bin/env node
// 交班场景演示：依次回放分支一（分段切换）、分支二（保留原组合收尾）、
// 以及试运转失败恢复变体，打印结构化交班说明。
import process from "node:process";
import { runSegmentedBranch, runHoldBranch, runFailureBranch, formatHandoverReport } from "../core/handover.mjs";

const only = process.argv.find((a) => a.startsWith("--branch="))?.split("=")[1];
const asJson = process.argv.includes("--json");

const runners = [
  { key: "1", name: "分支一·分段切换（alt 获现场应答后切换）", run: runSegmentedBranch },
  { key: "2", name: "分支二·保留原组合直到收尾（21h 边界切换）", run: runHoldBranch },
  { key: "fail", name: "变体·试运转失败后的受限办理与下一窗口恢复", run: runFailureBranch },
];

const selected = only ? runners.filter((r) => r.key === only) : runners;
const reports = [];
for (const r of selected) {
  const result = r.run();
  reports.push(result.report);
  if (!asJson) {
    console.log(formatHandoverReport(result));
    console.log();
  }
}
if (asJson) {
  console.log(JSON.stringify(reports, null, 2));
} else {
  console.log(`已完成 ${selected.length} 条交班办理回放；详细断言见 npm test（test/handover.test.mjs）。`);
}
