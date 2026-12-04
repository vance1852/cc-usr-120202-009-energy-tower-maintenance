// 零依赖 HTTP API：把 EnergyService 的办理能力暴露给运维/调度/模拟客户端。
// 角色通过 x-actor-role 头（或 body.actorRole）传递；service_manager 可办理两类业务。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DomainError } from "../core/kernel.mjs";
import { ScriptedPlayer, loadScenarioB } from "../core/scripted.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, "../../public");

const MAINT_ROLES = ["maintenance_operator", "service_manager"];
const DISPATCH_ROLES = ["energy_dispatcher", "service_manager"];
const CONFIG_ROLES = ["energy_dispatcher", "maintenance_operator", "service_manager"];

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new DomainError("INVALID", "请求体超过 2MB 限制"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(new DomainError("INVALID", `JSON 解析失败：${e.message}`));
      }
    });
    req.on("error", reject);
  });
}

function requireRole(body, req, allowed) {
  const role = req.headers["x-actor-role"] || body?.actorRole || null;
  if (role === "service_manager") return role;
  if (role && allowed.includes(role)) return role;
  throw new DomainError("FORBIDDEN", `该办理需要角色 ${allowed.join(" / ")}（可通过 x-actor-role 头传递），当前角色：${role ?? "未提供"}`);
}

// 极简路由：pattern 形如 /api/work-orders/:id
function matchRoute(method, pathname, routes) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const patternParts = route.pattern.split("/").filter(Boolean);
    const pathParts = pathname.split("/").filter(Boolean);
    if (patternParts.length !== pathParts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < patternParts.length; i += 1) {
      if (patternParts[i].startsWith(":")) params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
      else if (patternParts[i] !== pathParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

export function createApiServer(initialPlayer) {
  const world = { player: initialPlayer ?? new ScriptedPlayer({ scenarioId: "empty", setup: {}, timeline: [] }) };

  const routes = [
    // -- 基础与五类查询 -----------------------------------------------------
    { method: "GET", pattern: "/health", handle: ({ service }) => ({ ok: true, service: "energy-tower-heatpump", at: service.clock.now }) },
    {
      method: "GET", pattern: "/api/overview", handle: ({ service, query }) =>
        service.snapshot(query.at == null ? service.clock.now : Number(query.at)),
    },
    {
      method: "GET", pattern: "/api/available-combinations", handle: ({ service, query }) =>
        service.availableCombinations(query.at == null ? service.clock.now : Number(query.at)),
    },
    {
      method: "GET", pattern: "/api/running-config", handle: ({ service, query }) =>
        service.runningConfig(query.controllerId ?? null, query.at == null ? service.clock.now : Number(query.at)),
    },
    {
      method: "GET", pattern: "/api/heat-delivered", handle: ({ service, query }) =>
        service.heatDelivered({ meterId: query.meterId, generationId: query.generationId, zoneId: query.zoneId }),
    },
    { method: "GET", pattern: "/api/commitments", handle: ({ service, query }) => service.fulfillment(query.at ?? service.clock.now).commitments },
    {
      method: "GET", pattern: "/api/commitments/unfulfilled", handle: ({ service, query }) => {
        const ful = service.fulfillment(query.at ?? service.clock.now);
        return { at: ful.at, unfulfilled: ful.unfulfilled, activeRestrictions: ful.restrictions.filter((r) => r.status === "active"), restrictions: ful.restrictions };
      },
    },
    { method: "GET", pattern: "/api/windows", handle: ({ service }) => [...service.windows.values()] },
    { method: "GET", pattern: "/api/work-orders", handle: ({ service }) => [...service.workOrders.values()] },
    { method: "GET", pattern: "/api/work-orders/:id", handle: ({ service, params }) => service.workOrders.get(params.id) ?? (() => { throw new DomainError("NOT_FOUND", `工单不存在：${params.id}`); })() },
    { method: "GET", pattern: "/api/devices", handle: ({ service }) => [...service.devices.values()] },
    { method: "GET", pattern: "/api/controllers", handle: ({ service, query }) => service.runningConfig(query.controllerId ?? null) },
    { method: "GET", pattern: "/api/meters", handle: ({ service }) => service.heatDelivered() },
    { method: "GET", pattern: "/api/zones", handle: ({ service }) => [...service.zones.values()] },
    { method: "GET", pattern: "/api/combinations", handle: ({ service }) => service.availableCombinations() },
    { method: "GET", pattern: "/api/restrictions", handle: ({ service }) => [...service.restrictions.values()] },
    { method: "GET", pattern: "/api/reconciliations", handle: ({ service }) => [...service.reconciliations.values()] },
    { method: "GET", pattern: "/api/events", handle: ({ service, query }) => service.getLedger(Number(query.limit) || 200) },
    {
      method: "GET", pattern: "/api/next-adjustment", handle: ({ service, query }) =>
        service.nextAdjustment(query.at == null ? service.clock.now : Number(query.at), query.controllerId ?? null),
    },
    {
      method: "GET", pattern: "/api/sim/script", handle: ({ world }) => {
        const p = world.player;
        return {
          scenarioId: p.script.scenarioId ?? null,
          title: p.script.title ?? null,
          clockOriginLabel: p.script.clockOriginLabel ?? null,
          seedUntil: p.script.seedUntil ?? 0,
          status: p.status(),
          steps: p.steps.map((s) => ({ t: s.t, do: s.do, name: s.name ?? null, applied: p.applied.some((a) => a.index === s._index) })),
        };
      },
    },

    // -- 设备/配置接入（调度/管理） ----------------------------------------
    { method: "POST", pattern: "/api/devices", roles: CONFIG_ROLES, handle: ({ service, body }) => service.registerDevice(body) },
    { method: "POST", pattern: "/api/loops", roles: CONFIG_ROLES, handle: ({ service, body }) => service.registerLoop(body) },
    { method: "POST", pattern: "/api/zones", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.registerZone(body) },
    { method: "POST", pattern: "/api/combinations", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.defineCombination(body) },
    {
      method: "POST", pattern: "/api/combinations/:id/mark-tested", roles: DISPATCH_ROLES,
      handle: ({ service, params, body }) =>
        service.recordTrial({ configurationId: params.id, result: body.result ?? "passed", evidence: body.evidence ?? { note: body.note ?? "API 登记实测" }, at: body.at, workOrderId: body.workOrderId }),
    },

    // -- 承诺与窗口（调度） -------------------------------------------------
    { method: "POST", pattern: "/api/commitments", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.signMinimumCommitment(body) },
    { method: "POST", pattern: "/api/windows", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.createWindow(body) },
    { method: "POST", pattern: "/api/windows/:id/accept", roles: DISPATCH_ROLES, handle: ({ service, params, body }) => service.acceptWindow(params.id, body) },
    { method: "POST", pattern: "/api/dispatch/defer", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.acceptDeferral(body) },
    { method: "POST", pattern: "/api/dispatch/reservations", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.createReservation(body) },
    { method: "POST", pattern: "/api/dispatch/restrictions", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.declareRestriction(body) },
    { method: "POST", pattern: "/api/restrictions/:id/resolve", roles: DISPATCH_ROLES, handle: ({ service, params, body }) => service.resolveRestriction(params.id, body) },
    { method: "POST", pattern: "/api/reconcile", roles: DISPATCH_ROLES, handle: ({ service, body }) => service.fulfillment(body.at ?? service.clock.now) },

    // -- 控制器/调度下发与现场事实 ------------------------------------------
    { method: "POST", pattern: "/api/controllers/:id/issue", roles: DISPATCH_ROLES, handle: ({ service, params, body }) => service.issueCombination({ ...body, controllerId: params.id }) },
    { method: "POST", pattern: "/api/controllers/:id/ack", roles: DISPATCH_ROLES, handle: ({ service, params, body }) => service.applyControllerAck({ ...body, controllerId: params.id }) },
    { method: "POST", pattern: "/api/controllers/:id/link", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.setControllerLink(params.id, body.online, body) },
    { method: "POST", pattern: "/api/controllers/:id/envelope", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.confirmEnvelope(params.id, body.envelope ?? body, body) },
    { method: "POST", pattern: "/api/controllers/:id/local-adjustment", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.applyLocalAdjustment({ ...body, controllerId: params.id }) },
    { method: "POST", pattern: "/api/controllers/:id/state-report", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.reportControllerState({ ...body, controllerId: params.id }) },
    { method: "POST", pattern: "/api/reconciliations/:id/resolve", roles: DISPATCH_ROLES, handle: ({ service, params, body }) => service.resolveReconciliation(params.id, body) },

    // -- 维护办理（运维） ---------------------------------------------------
    { method: "POST", pattern: "/api/maintenance/orders", roles: MAINT_ROLES, handle: ({ service, body }) => service.openWorkOrder(body) },
    { method: "POST", pattern: "/api/maintenance/orders/:id/isolate", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.isolateWorkOrder(params.id, body) },
    { method: "POST", pattern: "/api/maintenance/orders/:id/sample", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.linkSampleToWorkOrder(params.id, body) },
    { method: "POST", pattern: "/api/maintenance/orders/:id/trial", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.recordTrial({ ...body, workOrderId: params.id }) },
    { method: "POST", pattern: "/api/maintenance/orders/:id/confirm-config", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.confirmConfig(params.id, body) },
    { method: "POST", pattern: "/api/maintenance/orders/:id/recover", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.recoverWorkOrder(params.id, body) },
    { method: "POST", pattern: "/api/maintenance/orders/:id/close", roles: MAINT_ROLES, handle: ({ service, params, body }) => service.closeWorkOrder(params.id, body) },
    { method: "POST", pattern: "/api/media-tests", roles: CONFIG_ROLES, handle: ({ service, body }) => service.recordMediumTest(body) },
    { method: "POST", pattern: "/api/samples", roles: MAINT_ROLES, handle: ({ service, body }) => service.recordSample(body) },

    // -- 消息接入（本地控制器/计量模拟或外部链路） ---------------------------
    { method: "POST", pattern: "/api/messages", handle: ({ service, body }) => service.ingestMessage(body) },

    // -- 模拟控制 -----------------------------------------------------------
    {
      method: "POST", pattern: "/api/sim/advance", handle: async ({ world, body }) => {
        const p = world.player;
        const target = body.to != null ? Number(body.to) : p.service.clock.now + Number(body.minutes ?? 60);
        const status = await p.advanceTo(target);
        return { status, at: p.service.clock.now };
      },
    },
    {
      method: "POST", pattern: "/api/sim/next-checkpoint", handle: async ({ world }) => {
        const p = world.player;
        const nextCp = p.steps.slice(p.cursor).find((s) => s.do === "checkpoint");
        if (!nextCp) return { advanced: false, reason: "没有更多检查点", status: p.status() };
        const status = await p.advanceTo(nextCp.t);
        return { advanced: true, checkpoint: { t: nextCp.t, name: nextCp.name }, status, at: p.service.clock.now };
      },
    },
    {
      method: "POST", pattern: "/api/sim/run-all", handle: async ({ world }) => {
        const status = await world.player.runAll();
        return { status, at: world.player.service.clock.now };
      },
    },
    {
      method: "POST", pattern: "/api/sim/reset", handle: async ({ world }) => {
        const script = world.player.script;
        const fresh = new ScriptedPlayer(script);
        await fresh.advanceTo(script.seedUntil ?? 0);
        world.player = fresh;
        return { reset: true, status: fresh.status(), at: fresh.service.clock.now };
      },
    },
  ];

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const pathname = url.pathname;
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const file = path.join(PUBLIC_DIR, "index.html");
        const html = fs.readFileSync(file);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      const matched = matchRoute(req.method, pathname, routes);
      if (!matched) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: `无此路径：${req.method} ${pathname}` } });
        return;
      }
      const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req) : {};
      if (matched.route.roles) requireRole(body, req, matched.route.roles);
      const ctx = {
        req,
        res,
        url,
        query: Object.fromEntries(url.searchParams),
        body,
        params: matched.params,
        service: world.player.service,
        world,
      };
      const data = await matched.route.handle(ctx);
      if (!res.writableEnded) sendJson(res, 200, data ?? { ok: true });
    } catch (error) {
      if (error instanceof DomainError) {
        sendJson(res, error.httpStatus, { error: { code: error.code, message: error.message, details: error.details } });
      } else {
        console.error("[api] 未处理错误：", error);
        sendJson(res, 500, { error: { code: "INTERNAL", message: error.message } });
      }
    }
  });

  return { server, world, routes };
}

export function startServer(port = Number(process.env.PORT ?? 3000)) {
  const script = loadScenarioB();
  const player = new ScriptedPlayer(script);
  return player.advanceTo(script.seedUntil ?? 0).then(() => {
    const { server } = createApiServer(player);
    server.listen(port, "0.0.0.0", () => {
      console.log(`能源塔热泵供热运维服务已启动：http://127.0.0.1:${port}/`);
      console.log(`场景：${script.scenarioId}（播种到 T+${script.seedUntil}min）；看板与五类查询见首页。`);
    });
    return server;
  });
}
