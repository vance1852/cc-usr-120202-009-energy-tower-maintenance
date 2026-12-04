import test from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/api/server.mjs";
import { ScriptedPlayer, loadScenarioB } from "../src/core/scripted.mjs";

async function startServer() {
  const player = new ScriptedPlayer(loadScenarioB());
  await player.advanceTo(loadScenarioB().seedUntil ?? 135);
  const { server } = createApiServer(player);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { server, base: `http://127.0.0.1:${port}` };
}

test("HTTP API：五类查询、角色门禁、模拟推进与消息去重", async (t) => {
  const { server, base } = await startServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  let res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, service: "energy-tower-heatpump", at: 135 });

  res = await fetch(`${base}/api/available-combinations`);
  const combos = await res.json();
  assert.ok(combos.some((c) => c.comboId === "W-standby" && c.isActual && c.switchIssuable));
  assert.ok(combos.some((c) => c.comboId === "W-base" && !c.switchIssuable));

  res = await fetch(`${base}/api/running-config`);
  const running = await res.json();
  assert.equal(running[0].actualCombinationId, "W-standby");
  assert.equal(running[0].expectedCombinationId, "W-standby");

  res = await fetch(`${base}/api/heat-delivered`);
  const heat = await res.json();
  assert.equal(heat.meters[0].generations[0].totalDelivered, 7.5);

  res = await fetch(`${base}/api/commitments/unfulfilled`);
  const unfulfilled = await res.json();
  assert.ok(unfulfilled.unfulfilled.length >= 3);

  res = await fetch(`${base}/api/next-adjustment`);
  const next = await res.json();
  assert.ok(next.actionableCombos.some((c) => c.comboId === "W-standby"));
  assert.ok(next.rules.length >= 4);

  // 角色门禁：无角色办理维护工单 → 403。
  res = await fetch(`${base}/api/maintenance/orders`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "sampling", targetDeviceIds: ["HP-W2"] }),
  });
  assert.equal(res.status, 403);
  const forbidden = await res.json();
  assert.equal(forbidden.error.code, "FORBIDDEN");

  // 运维角色可办理。
  res = await fetch(`${base}/api/maintenance/orders`, {
    method: "POST", headers: { "content-type": "application/json", "x-actor-role": "maintenance_operator" },
    body: JSON.stringify({ workOrderId: "WO-API-T", type: "sampling", targetDeviceIds: ["HP-W2"] }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, "WO-API-T");

  // 调度角色才能下发组合（运维角色被拒）。
  res = await fetch(`${base}/api/controllers/CTRL-W/issue`, {
    method: "POST", headers: { "content-type": "application/json", "x-actor-role": "maintenance_operator" },
    body: JSON.stringify({ comboId: "W-standby" }),
  });
  assert.equal(res.status, 403);

  // 推进到重连检查点。
  res = await fetch(`${base}/api/sim/next-checkpoint`, { method: "POST" });
  const adv = await res.json();
  assert.equal(adv.checkpoint.t, 320);
  res = await fetch(`${base}/api/running-config`);
  const running2 = await res.json();
  assert.equal(running2[0].expectedCombinationId, "W-boost");
  assert.equal(running2[0].actualCombinationId, "W-standby");
  assert.equal(running2[0].openReconciliations.length, 1);

  // 消息接入与 messageId 去重。
  const envelope = {
    envelopeId: "env-api-test-1", messageId: "msg-api-test-1", operation: "heat_increment",
    deviceId: "HM-W1", observedAt: 321, payload: { meterId: "HM-W1", amount: 1 },
  };
  res = await fetch(`${base}/api/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope) });
  assert.equal((await res.json()).accepted, true);
  res = await fetch(`${base}/api/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...envelope, envelopeId: "env-api-test-2" }),
  });
  assert.equal((await res.json()).duplicate, true);

  // 看板首页。
  res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("供热承诺核对台"));

  // 重置回到播种点。
  res = await fetch(`${base}/api/sim/reset`, { method: "POST" });
  const reset = await res.json();
  assert.equal(reset.at, 135);
});

test("HTTP API：非法消息返回 400，未知路由返回 404", async (t) => {
  const { server, base } = await startServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let res = await fetch(`${base}/api/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ envelopeId: "x" }),
  });
  assert.equal(res.status, 400);
  res = await fetch(`${base}/api/no-such-path`);
  assert.equal(res.status, 404);
});
