#!/usr/bin/env node
// 第二组设备/区域/维护事件（fixtures/scenario-b.json 西站）的可交互回放演示。
// 在 5 个关键检查点打印：可用组合 / 实际运行配置 / 已交付热量 / 未兑现承诺 / 下一可调范围。
import process from "node:process";
import { loadScenarioB, ScriptedPlayer } from "../core/scripted.mjs";

const asJson = process.argv.includes("--json");
const CHECKPOINTS = [
  { t: 135, name: "隔离 HP-W1 后、W-standby 已回执（初始播种点）" },
  { t: 320, name: "控制器断网期间本地完成启停，重连上报产生期望/实际核对" },
  { t: 420, name: "G 窗口进入，能力核算不足，保存受限范围" },
  { t: 470, name: "W-super/HP-W3 试运转失败" },
  { t: 840, name: "延期窗口履约完成，全量核对" },
];

function clockLabel(t) {
  const total = 8 * 60 + Number(t);
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}（T+${t}min）`;
}

function printBoard(service, t, title) {
  const lines = [];
  lines.push("\n" + "━".repeat(84));
  lines.push(`查询快照 @ ${clockLabel(t)} — ${title}`);
  lines.push("━".repeat(84));

  // ① 当前可用组合
  const combos = service.availableCombinations(t);
  lines.push("① 当前可用组合（能力 = 台账能力 × 介质系数 × 室外塔系数）");
  for (const c of combos) {
    const flags = [c.isActual ? "★实际" : null, c.isExpected ? "◆期望" : null].filter(Boolean).join(" ");
    const state = c.switchIssuable ? "可下发" : "不可下发";
    lines.push(
      `  [${state}] ${c.comboId.padEnd(11)} 有效能力 ${String(c.effectiveCapacity).padStart(5)}kW ` +
        `(名义 ${c.nominalCapacity} × 介质 ${c.mediumFactor} × 室外 ${c.outdoorFactor}) ${flags}`,
    );
    if (!c.switchIssuable) lines.push(`      阻断：${c.blockers.join("；")}`);
    else if (c.requiresProof && !c.proof.proofComplete) lines.push(`      证据状态：实测=${c.proof.tested} 失败=${c.proof.testFailed} 回执=${c.proof.acked}`);
  }

  // ② 实际运行配置（期望 vs 实际严格分离）
  lines.push("② 实际运行配置（后台期望 ≠ 设备实际）");
  for (const rc of service.runningConfig(null, t)) {
    lines.push(
      `  控制器 ${rc.controllerId} 链路=${rc.online ? "在线" : "离线"} ` +
        `期望=${rc.expectedCombinationId ?? "—"} 实际=${rc.actualCombinationId ?? "—"}` +
        (rc.expectedActualDistinct ? " ⚠不一致" : " ✓一致"),
    );
    const env = rc.safetyEnvelope;
    lines.push(
      `      安全包络：${env?.confirmed ? "已确认" : "未确认"}；允许组合=[${(env?.allowedCombinationIds ?? []).join(",") || "—"}]；` +
        `设定区间=[${(env?.setpointRange ?? []).join(",")}]；允许动作=[${(env?.allowedActions ?? []).join(",") || "—"}]`,
    );
    if (rc.openReconciliations.length) {
      for (const r of rc.openReconciliations) {
        lines.push(`      未闭合核对 ${r.id}：${r.summary}`);
      }
    }
    lines.push(`      本地调整记录 ${rc.localAdjustments.length} 笔；排队命令 ${rc.pendingCommands.filter((c) => ["queued", "delivered"].includes(c.status)).length} 笔`);
  }

  // ③ 已交付热量
  const heat = service.heatDelivered();
  lines.push("③ 已交付热量（热源表按计量代际分开；区域侧用热另计）");
  for (const m of heat.meters) {
    for (const g of m.generations) {
      lines.push(
        `  表 ${m.meterId} 代际 ${g.generationId}（${g.epoch}，${g.reason}）：累计 ${g.totalDelivered} kWh，${g.incrementCount} 条增量` +
          (g.closedAt != null ? `，已于 T+${g.closedAt} 关闭` : "，当前代际"),
      );
    }
  }
  lines.push(`  区域侧用热观测合计 ${heat.zoneDeliveredTotal}：` + heat.zoneDeliveries.map((d) => `${d.zoneId}=${d.amount}`).join("，"));

  // ④ 未兑现承诺
  const ful = service.fulfillment(t);
  lines.push("④ 供热承诺核对（未兑现项 + 受限范围）");
  for (const c of ful.commitments) {
    const mark = c.remainingAmount > 1e-9 ? "✗未兑现" : "✓已履约";
    lines.push(
      `  ${mark} ${c.commitmentId} 区域 ${c.zoneId}（${c.independentGuarantee ? "独立保证" : "可延期"}）：` +
        `最低 ${c.minimumAmount}，已交付 ${c.deliveredAmount}，剩余 ${c.remainingAmount}，状态 ${c.status}`,
    );
  }
  if (!ful.unfulfilled.length) lines.push("  （当前时刻无未兑现最低承诺）");
  for (const r of ful.restrictions) {
    lines.push(`  受限范围 ${r.id} [${r.status}]：${r.reason}`);
    for (const rc of r.recoveryConditions) {
      const desc = typeof rc === "string" ? rc : `${rc.id} ${rc.description}`;
      lines.push(`      恢复条件：${desc}`);
    }
  }

  // ⑤ 下一次可调整范围
  const next = service.nextAdjustment(t);
  lines.push("⑤ 下一次可调整范围");
  lines.push(`  现在可下发组合：[${next.actionableCombos.map((x) => `${x.comboId}(${x.effectiveCapacity}kW)`).join(", ")}]`);
  for (const b of next.blockedCombos) {
    lines.push(`  阻断组合 ${b.comboId}：${b.reasons.join("；")}`);
  }
  for (const c of next.controllers) {
    lines.push(`  控制器 ${c.controllerId}（${c.online ? "在线" : "离线"}）：${c.adjustRule}`);
    const occParts = Object.entries(c.occupancy ?? {})
      .filter(([, o]) => (o.holders ?? []).length > 0)
      .map(([comboId, o]) => `${comboId} 未来硬占用至 T+${o.until}min（${o.holders.map((h) => h.kind).join("/")}）`);
    if (occParts.length) lines.push(`      设备占用：${occParts.join("；")}`);
    if (c.openReconciliationIds.length) lines.push(`      未闭合核对：${c.openReconciliationIds.join(",")}`);
  }
  for (const wo of next.openWorkOrders) {
    lines.push(
      `  未闭环工单 ${wo.id}（${wo.type}/${wo.status}，设备 ${wo.targetDeviceIds.join("+") || "—"}）：` +
        (wo.canRecover ? "恢复条件已齐" : `硬阻断=${wo.blockers.join("；") || "无"}`) +
        (wo.considerations.length ? `；窗口考量：${wo.considerations.join("；")}` : ""),
    );
  }
  lines.push("  规则：");
  for (const rule of next.rules) lines.push(`    - ${rule}`);

  console.log(lines.join("\n"));
}

const script = loadScenarioB();
const player = new ScriptedPlayer(script);

if (asJson) {
  await player.runAll();
  console.log(JSON.stringify(player.service.snapshot(player.service.clock.now), null, 2));
  process.exit(0);
}

for (const cp of CHECKPOINTS) {
  await player.advanceTo(cp.t);
  printBoard(player.service, cp.t, cp.name);
}
const status = player.status();
console.log("\n" + "=".repeat(84));
console.log(`西站场景回放完成：应用步骤 ${status.appliedCount}/${status.totalSteps}；检查点 ${status.checkpoints.map((c) => `${c.name}@${c.t}`).join("、")}`);
const expectedErrors = player.errors.filter((e) => e.expected);
console.log(`预期内的业务拒绝 ${expectedErrors.length} 笔：` + expectedErrors.map((e) => `${e.t}min ${e.do}→${e.code}`).join("；"));
const unexpected = player.errors.filter((e) => !e.expected);
if (unexpected.length) {
  console.error("存在非预期错误：", unexpected);
  process.exit(1);
}
console.log("提示：启动 HTTP 服务后可用 GET /api/overview 与 /api/sim/advance 交互查询同一世界；浏览器打开 http://localhost:3000/ 查看看板。");
