// 能源塔热泵供热运维核心服务（零依赖、纯 Node ESM）。
// 所有业务办理与消息接入都经过这里；HTTP 层与 CLI/演练脚本只是薄适配。
import { Clock, DomainError, fail, round2 } from "./kernel.mjs";
import {
  DEVICE_KINDS,
  deviceEligibility,
  evaluateCombo,
  listComboEvaluations,
  fulfillmentReport,
  nextAdjustableScope,
  recoveryBlockers,
  deliveredForCommitment,
} from "./policy.mjs";

export class EnergyService {
  constructor(options = {}) {
    this.clock = options.clock ?? new Clock(0);
    this.ledger = [];
    this._seq = 0;
    this._counters = new Map();

    this.devices = new Map();
    this.loops = new Map();
    this.controllers = new Map();
    this.outdoor = new Map(); // siteId -> 最新遥测
    this.outdoorHistory = [];
    this.mediumTests = [];
    this.samples = new Map();
    this.combos = new Map();
    this.zones = new Map();
    this.commitments = new Map();
    this.windows = new Map();
    this.reservations = new Map();
    this.deferrals = new Map();
    this.workOrders = new Map();
    this.meters = new Map();
    this.generations = new Map();
    this.deliveries = [];
    this.plans = new Map();
    this.adjustments = [];
    this.reconciliations = new Map();
    this.restrictions = new Map();
    this.continuityDeclarations = [];

    this.messages = new Map(); // messageId -> 已处理消息事实
    this.envelopeIds = new Set();
  }

  // -- 基础工具 -------------------------------------------------------------

  uid(prefix) {
    const n = (this._counters.get(prefix) ?? 0) + 1;
    this._counters.set(prefix, n);
    return `${prefix}-${n.toString(36)}`;
  }

  _at(at) {
    return at == null ? this.clock.now : Number(at);
  }

  _actor(input = {}) {
    return { actorId: input.actorId ?? "system", actorRole: input.actorRole ?? "system" };
  }

  log(kind, details = {}) {
    const at = this._at(details.at);
    const actor = this._actor(details);
    const entry = {
      seq: ++this._seq,
      at,
      kind,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      summary: details.summary ?? kind,
      details: details.details ?? {},
    };
    this.ledger.push(entry);
    return entry;
  }

  getLedger(limit = 200) {
    return this.ledger.slice(-limit);
  }

  // -- 设备接入 -------------------------------------------------------------

  registerLoop(input) {
    const id = input.loopId;
    if (!id) fail("INVALID", "loopId 必填");
    if (this.loops.has(id)) return this.loops.get(id);
    const loop = {
      loopId: id,
      name: input.name ?? id,
      medium: input.medium ?? "闭式载热介质",
      siteId: input.siteId ?? null,
      registeredAt: this._at(input.at),
    };
    this.loops.set(id, loop);
    this.log("loop-registered", { at: loop.registeredAt, ...input, summary: `登记回路 ${id}` });
    return loop;
  }

  registerDevice(input) {
    const { deviceId, kind } = input;
    if (!deviceId) fail("INVALID", "deviceId 必填");
    if (!DEVICE_KINDS.includes(kind)) fail("INVALID", `未知设备类型：${kind}`);
    if (this.devices.has(deviceId)) return this.devices.get(deviceId);
    const at = this._at(input.at);
    const device = {
      deviceId,
      kind,
      label: input.label ?? deviceId,
      siteId: input.siteId ?? null,
      loopId: input.loopId ?? null,
      ratedCapacity: input.ratedCapacity ?? null, // 铭牌能力仅作参考，不得在资格失效后直接用于可供热量
      epoch: input.epoch ?? `epoch-${deviceId}-1`,
      qualificationStatus: input.qualificationStatus ?? "qualified",
      status: input.status ?? "registered",
      online: kind === "controller" ? false : input.online ?? null,
      registeredAt: at,
      isolations: [],
      metadata: input.metadata ?? {},
    };
    this.devices.set(deviceId, device);
    this.log("device-registered", {
      at,
      actorId: input.actorId,
      actorRole: input.actorRole,
      summary: `接入设备 ${deviceId}（${kind}）`,
      details: { deviceId, kind, ratedCapacity: device.ratedCapacity, epoch: device.epoch },
    });
    if (kind === "controller") this.registerController({ controllerId: deviceId, ...input });
    return device;
  }

  registerController(input) {
    const controllerId = input.controllerId ?? input.deviceId;
    if (!controllerId) fail("INVALID", "controllerId 必填");
    if (this.controllers.has(controllerId)) return this.controllers.get(controllerId);
    const at = this._at(input.at);
    if (!this.devices.has(controllerId)) {
      this.registerDevice({ deviceId: controllerId, kind: "controller", label: input.label ?? controllerId, at, actorId: input.actorId, actorRole: input.actorRole });
    }
    const controller = {
      controllerId,
      deviceId: input.deviceId ?? controllerId,
      siteId: input.siteId ?? this.devices.get(controllerId)?.siteId ?? null,
      online: Boolean(input.online),
      lastSeenAt: input.online ? at : null,
      expectedCombinationId: null, // 后台期望组合
      actualCombinationId: null, // 设备实际组合（仅由现场回执/本地状态报告改变）
      actualSinceAt: null,
      safetyEnvelope: input.safetyEnvelope ?? {
        confirmed: false,
        confirmedAt: null,
        allowedCombinationIds: [],
        setpointRange: [0, 100],
        allowedActions: [],
      },
      pendingCommands: [],
      localAdjustments: [],
    };
    this.controllers.set(controllerId, controller);
    this.log("controller-registered", { at, summary: `登记现场控制器 ${controllerId}` });
    return controller;
  }

  confirmEnvelope(controllerId, envelope, input = {}) {
    const c = this._controller(controllerId);
    const at = this._at(input.at);
    c.safetyEnvelope = {
      confirmed: true,
      confirmedAt: at,
      allowedCombinationIds: envelope.allowedCombinationIds ?? [],
      setpointRange: envelope.setpointRange ?? [0, 100],
      allowedActions: envelope.allowedActions ?? [],
      note: envelope.note ?? "",
    };
    this.log("safety-envelope-confirmed", {
      at,
      actorId: input.actorId,
      actorRole: input.actorRole,
      summary: `控制器 ${controllerId} 安全包络已确认`,
      details: c.safetyEnvelope,
    });
    return c.safetyEnvelope;
  }

  setControllerLink(controllerId, online, input = {}) {
    const c = this._controller(controllerId);
    const at = this._at(input.at);
    c.online = Boolean(online);
    if (online) c.lastSeenAt = at;
    const device = this.devices.get(c.deviceId);
    if (device) device.online = c.online;
    this.log("controller-link", {
      at,
      summary: `控制器 ${controllerId} ${online ? "上线" : "离线"}`,
      details: { online: c.online, reason: input.reason ?? null },
    });
    return c;
  }

  _controller(controllerId) {
    const c = this.controllers.get(controllerId);
    if (!c) fail("NOT_FOUND", `控制器不存在：${controllerId}`);
    return c;
  }

  // -- 室外能力与介质检测 ----------------------------------------------------

  reportOutdoor(input) {
    const at = this._at(input.at);
    const reading = {
      siteId: input.siteId,
      at,
      tempC: input.tempC ?? null,
      towerFactor: round2(input.towerFactor ?? this._defaultTowerFactor(input.tempC)),
      sourceMessageId: input.messageId ?? null,
    };
    this.outdoor.set(input.siteId, reading);
    this.outdoorHistory.push(reading);
    this.log("outdoor-telemetry", { at, summary: `室外换热能力更新 site=${input.siteId} factor=${reading.towerFactor}`, details: reading });
    return reading;
  }

  _defaultTowerFactor(tempC) {
    if (tempC == null) return 1;
    if (tempC >= 0) return 1;
    return round2(Math.max(0.6, 1 + Number(tempC) * 0.02)); // -6℃ -> 0.88
  }

  recordSample(input) {
    const at = this._at(input.at);
    const sample = {
      id: input.sampleId ?? this.uid("SMP"),
      loopId: input.loopId,
      workOrderId: input.workOrderId ?? null,
      sampledAt: at,
      samplePoint: input.samplePoint ?? "回路取样口",
      status: "sampled",
      note: input.note ?? "",
    };
    if (!this.loops.has(sample.loopId)) fail("NOT_FOUND", `回路不存在：${sample.loopId}`);
    this.samples.set(sample.id, sample);
    if (sample.workOrderId) {
      const wo = this.workOrders.get(sample.workOrderId);
      if (wo) wo.timeline.push({ at, action: "medium-sampled", note: sample.id });
    }
    this.log("medium-sampled", { at, actorId: input.actorId, actorRole: input.actorRole, summary: `回路 ${sample.loopId} 介质取样 ${sample.id}`, details: sample });
    return sample;
  }

  recordMediumTest(input) {
    const at = this._at(input.at);
    if (!input.loopId) fail("INVALID", "loopId 必填");
    if (!["pass", "fail", "conditional"].includes(input.result)) fail("INVALID", "检测结果必须是 pass/fail/conditional");
    const test = {
      id: input.testId ?? this.uid("MT"),
      loopId: input.loopId,
      result: input.result,
      factor: input.factor ?? (input.result === "pass" ? 1 : 0),
      sampledAt: input.sampledAt ?? at,
      validFrom: Number(input.validFrom ?? at),
      validUntil: Number(input.validUntil ?? at),
      evidenceRef: input.evidenceRef ?? input.messageId ?? null,
      workOrderId: input.workOrderId ?? null,
      note: input.note ?? "",
      recordedAt: at,
    };
    if (test.validUntil <= test.validFrom) fail("INVALID", "介质有效期区间无效（validUntil 必须晚于 validFrom）");
    this.mediumTests.push(test);
    if (test.workOrderId) {
      const wo = this.workOrders.get(test.workOrderId);
      if (wo) wo.timeline.push({ at, action: "medium-result", note: `${test.id}:${test.result}` });
    }
    this.log("medium-result", {
      at,
      actorId: input.actorId,
      actorRole: input.actorRole,
      summary: `介质检测 ${test.id} 回路 ${test.loopId} 结论 ${test.result}，有效期 [${test.validFrom},${test.validUntil})`,
      details: test,
    });
    return test;
  }

  // -- 组合、区域、承诺、窗口 -------------------------------------------------

  defineCombination(input) {
    if (!input.comboId) fail("INVALID", "comboId 必填");
    if (this.combos.has(input.comboId)) return this.combos.get(input.comboId);
    for (const deviceId of input.requiredDeviceIds ?? []) {
      if (!this.devices.has(deviceId)) fail("NOT_FOUND", `组合引用未登记设备：${deviceId}`);
    }
    if (input.loopId && !this.loops.has(input.loopId)) fail("NOT_FOUND", `组合引用未登记回路：${input.loopId}`);
    const combo = {
      id: input.comboId,
      label: input.label ?? input.comboId,
      controllerId: input.controllerId ?? null,
      loopId: input.loopId ?? null,
      siteId: input.siteId ?? this.loops.get(input.loopId)?.siteId ?? null,
      requiredDeviceIds: [...(input.requiredDeviceIds ?? [])],
      nominalCapacity: Number(input.nominalCapacity ?? 0),
      allowsZoneIds: [...(input.allowsZoneIds ?? [])],
      earliestAt: input.earliestAt ?? null,
      requiresProof: input.requiresProof ?? null, // 'tested' | 'tested+ack'
      proof: { testedAt: null, testResult: null, trialEvidence: null, ackedAt: null, ackMessageId: null, configConfirmed: null },
      note: input.note ?? "",
      definedAt: this._at(input.at),
    };
    this.combos.set(combo.id, combo);
    this.log("combination-defined", { at: combo.definedAt, summary: `定义运行组合 ${combo.id}（铭牌/台账能力 ${combo.nominalCapacity}）`, details: { comboId: combo.id, requiredDeviceIds: combo.requiredDeviceIds } });
    return combo;
  }

  registerZone(input) {
    if (!input.zoneId) fail("INVALID", "zoneId 必填");
    if (this.zones.has(input.zoneId)) return this.zones.get(input.zoneId);
    const zone = {
      id: input.zoneId,
      label: input.label ?? input.zoneId,
      acceptedMin: Number(input.acceptedMin ?? 0),
      preferredSpan: input.preferredSpan ?? [0, 0],
      allowsDelayedAdd: Boolean(input.allowsDelayedAdd),
      independentGuarantee: Boolean(input.independentGuarantee),
      createdAt: this._at(input.at),
    };
    this.zones.set(zone.id, zone);
    this.log("zone-registered", { at: zone.createdAt, summary: `登记用热区域 ${zone.id} 最低 ${zone.acceptedMin}`, details: zone });
    return zone;
  }

  signMinimumCommitment(input) {
    const zone = this.zones.get(input.zoneId);
    if (!zone) fail("NOT_FOUND", `区域不存在：${input.zoneId}`);
    const id = input.id ?? `CM-${zone.id}`;
    if (this.commitments.has(id)) return this.commitments.get(id);
    const at = this._at(input.at);
    const amount = Number(input.amount ?? zone.acceptedMin);
    const period = input.period ?? zone.preferredSpan;
    const commitment = {
      id,
      zoneId: zone.id,
      kind: "minimum",
      amount,
      signedAt: at,
      period: [...period], // 原始最低时段，永不被延期覆盖
      currentPeriod: [...period], // 当前应履约时段（延期后指向新窗口）
      status: "effective",
      sourceMessageId: input.messageId ?? null,
      deferralId: null,
      restrictionId: null,
      note: input.note ?? "",
    };
    this.commitments.set(id, commitment);
    this.log("minimum-commitment-signed", {
      at,
      actorId: input.actorId,
      actorRole: input.actorRole ?? "energy_dispatcher",
      summary: `区域 ${zone.id} 生效最低供热承诺 ${amount}，最低时段 [${period}]`,
      details: { commitmentId: id, zoneId: zone.id, amount, period },
    });
    return commitment;
  }

  createWindow(input) {
    const id = input.windowId ?? this.uid("WIN");
    if (this.windows.has(id)) return this.windows.get(id);
    const at = this._at(input.at);
    const window = {
      id,
      code: input.code ?? id,
      zoneId: input.zoneId ?? null,
      span: [...(input.span ?? [at, at])],
      kind: input.kind ?? "window", // minimum | request | replacement | deferred
      requestedAmount: Number(input.requestedAmount ?? 0),
      minimumAmount: Number(input.minimumAmount ?? 0),
      status: input.status ?? "proposed",
      commitmentId: input.commitmentId ?? null,
      comboId: input.comboId ?? null,
      reservationId: null,
      deferralId: input.deferralId ?? null,
      note: input.note ?? "",
      createdAt: at,
      updatedAt: at,
    };
    this.windows.set(id, window);
    this.log("window-created", { at, summary: `建立供热窗口 ${id} 区域 ${window.zoneId ?? "多区域"} 时段 [${window.span}]`, details: window });
    return window;
  }

  acceptWindow(windowId, input = {}) {
    const w = this.windows.get(windowId);
    if (!w) fail("NOT_FOUND", `供热窗口不存在：${windowId}`);
    const at = this._at(input.at);
    w.status = "accepted";
    w.updatedAt = at;
    if (input.comboId) w.comboId = input.comboId;
    this.log("window-accepted", { at, actorId: input.actorId, actorRole: input.actorRole, summary: `供热窗口 ${windowId} 已受理`, details: { windowId, comboId: w.comboId } });
    return w;
  }

  createReservation(input) {
    const id = input.reservationId ?? this.uid("RSV");
    if (this.reservations.has(id)) return this.reservations.get(id);
    const at = this._at(input.at);
    const reservation = {
      id,
      comboId: input.comboId,
      zoneId: input.zoneId,
      span: [...input.span],
      amount: Number(input.amount ?? 0),
      kind: input.kind ?? "protected-reservation",
      status: input.status ?? "held", // held | consumed | cancelled | released
      workOrderId: input.workOrderId ?? null,
      windowId: input.windowId ?? null,
      createdAt: at,
      updatedAt: at,
      note: input.note ?? "",
    };
    this.reservations.set(id, reservation);
    if (reservation.windowId) {
      const w = this.windows.get(reservation.windowId);
      if (w) w.reservationId = id;
    }
    this.log("protected-reservation", { at, summary: `组合 ${input.comboId} 为区域 ${input.zoneId} 保护预留 [${input.span}]（${id}）`, details: reservation });
    return reservation;
  }

  // 取消 B 后段保留的硬门槛：替代组合已获现场回执，且 B 的最低热量已实际交付。
  cancelReplacementForZone(input) {
    const at = this._at(input.at);
    const zoneId = input.zoneId;
    const reservation = [...this.reservations.values()]
      .filter((r) => r.zoneId === zoneId && r.kind === "protected-reservation" && r.status === "held")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!reservation) fail("NOT_FOUND", `区域 ${zoneId} 没有处于 held 的后段保留`);
    const combo = this.combos.get(reservation.comboId);
    const commitment = [...this.commitments.values()].find((c) => c.zoneId === zoneId);
    const delivered = commitment ? deliveredForCommitment(this, commitment) : 0;
    const guards = [];
    if (!combo?.proof?.ackedAt || Number(combo.proof.ackedAt) > at) {
      guards.push(`替代组合 ${reservation.comboId} 尚未在 ${at} 前收到现场实际回执`);
    }
    if (!commitment || delivered + 1e-9 < Number(commitment.amount)) {
      guards.push(`区域 ${zoneId} 最低承诺 ${commitment?.amount ?? "?"} 仅交付 ${delivered}，未确认实际收到替代热量`);
    }
    if (guards.length) {
      fail("BLOCKED", `不能取消区域 ${zoneId} 的后段保留：${guards.join("；")}`, { reservationId: reservation.id, guards });
    }
    reservation.status = "cancelled";
    reservation.cancelledAt = at;
    reservation.cancelReason = input.reason ?? "替代组合已实际供热，后段保留不再需要";
    reservation.updatedAt = at;
    if (reservation.windowId) {
      const w = this.windows.get(reservation.windowId);
      if (w && ["proposed", "accepted"].includes(w.status)) w.status = "cancelled";
    }
    this.log("replacement-window-cancelled", {
      at,
      actorId: input.actorId,
      actorRole: input.actorRole,
      summary: `区域 ${zoneId} 后段保留 ${reservation.id} 在替代实供后取消`,
      details: { reservationId: reservation.id, delivered, ackedAt: combo.proof.ackedAt },
    });
    return { reservation, delivered };
  }

  holdReplacementForZone(input) {
    const at = this._at(input.at);
    const reservation = [...this.reservations.values()]
      .filter((r) => r.zoneId === input.zoneId && r.kind === "protected-reservation")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!reservation) fail("NOT_FOUND", `区域 ${input.zoneId} 没有后段保留`);
    reservation.status = "held";
    reservation.heldAt = at;
    reservation.holdNote = input.reason ?? "等待原组合收尾，后段保留继续占用设备";
    reservation.updatedAt = at;
    this.log("replacement-window-held", { at, summary: `区域 ${input.zoneId} 后段保留 ${reservation.id} 维持占用`, details: { span: reservation.span, comboId: reservation.comboId } });
    return reservation;
  }

  acceptDeferral(input) {
    const at = this._at(input.at);
    const commitment = input.commitmentId ? this.commitments.get(input.commitmentId) : [...this.commitments.values()].find((c) => c.zoneId === input.zoneId);
    if (!commitment) fail("NOT_FOUND", `找不到区域 ${input.zoneId ?? input.commitmentId} 的生效承诺`);
    const deferral = {
      id: input.deferralId ?? this.uid("DEF"),
      commitmentId: commitment.id,
      zoneId: commitment.zoneId,
      acceptedAt: at,
      originalSpan: [...commitment.period],
      newSpan: [...input.newSpan],
      confirmedBy: input.confirmedBy ?? "用热方",
      status: "confirmed",
      reason: input.reason ?? "可延期需求经确认后调整到新窗口",
    };
    this.deferrals.set(deferral.id, deferral);
    commitment.deferralId = deferral.id;
    commitment.currentPeriod = [...deferral.newSpan]; // 原 period 保留
    this.log("defer-accepted", {
      at,
      actorId: input.actorId,
      actorRole: input.actorRole ?? "energy_dispatcher",
      summary: `区域 ${commitment.zoneId} 承诺 ${commitment.id} 延期至 [${deferral.newSpan}]，确认方 ${deferral.confirmedBy}`,
      details: deferral,
    });
    return deferral;
  }

  declareRestriction(input) {
    const at = this._at(input.at);
    const restriction = {
      id: input.restrictionId ?? this.uid("RS"),
      at,
      reason: input.reason,
      status: "active",
      preservedMinimums: input.preservedMinimums ?? [], // [{commitmentId, zoneId, amount, basis}]
      restrictedZones: input.restrictedZones ?? [], // [{zoneId, commitmentId, remaining, arrangement}]
      recoveryConditions: input.recoveryConditions ?? [], // [string | {id, description}]
      relatedWindowIds: input.relatedWindowIds ?? [],
      createdAt: at,
      resolvedAt: null,
      resolution: null,
    };
    this.restrictions.set(restriction.id, restriction);
    for (const item of restriction.restrictedZones) {
      const c = item.commitmentId ? this.commitments.get(item.commitmentId) : [...this.commitments.values()].find((x) => x.zoneId === item.zoneId);
      if (c) c.restrictionId = restriction.id;
    }
    this.log("restricted-scope-declared", { at, summary: `保存受限范围 ${restriction.id}：${restriction.reason}`, details: restriction });
    return restriction;
  }

  resolveRestriction(restrictionId, input = {}) {
    const r = this.restrictions.get(restrictionId);
    if (!r) fail("NOT_FOUND", `受限范围不存在：${restrictionId}`);
    const at = this._at(input.at);
    r.status = input.status ?? "resolved";
    r.resolvedAt = at;
    r.resolution = input.resolution ?? "";
    for (const c of this.commitments.values()) if (c.restrictionId === restrictionId && r.status === "resolved") c.restrictionId = null;
    this.log("restricted-scope-resolved", { at, summary: `受限范围 ${restrictionId} 状态 → ${r.status}`, details: { resolution: r.resolution } });
    return r;
  }

  declareContinuity(input) {
    const at = this._at(input.at);
    const item = { id: this.uid("CONT"), at, zoneId: input.zoneId, comboId: input.comboId, statement: input.statement ?? "", actorId: input.actorId ?? "dispatcher" };
    this.continuityDeclarations.push(item);
    this.log("continuity-declared", { at, summary: `区域 ${input.zoneId} 由组合 ${input.comboId} 继续独立保障`, details: item });
    return item;
  }

  markComboSignal(comboId, signal, input = {}) {
    const combo = this.combos.get(comboId);
    if (!combo) fail("NOT_FOUND", `组合不存在：${comboId}`);
    const at = this._at(input.at);
    const record = { at, note: input.note ?? "", messageId: input.messageId ?? null };
    combo.proof[signal] = record; // trialReadyAt | deviceReadyAt
    this.log("combo-signal", { at, summary: `组合 ${comboId} 收到现场信号 ${signal}`, details: { signal, ...record } });
    return record;
  }

  completeWindow(windowId, input = {}) {
    const w = this.windows.get(windowId);
    if (!w) fail("NOT_FOUND", `供热窗口不存在：${windowId}`);
    const at = this._at(input.at);
    w.status = "completed";
    w.completedAt = at;
    w.updatedAt = at;
    this.log("window-completed", { at, summary: `供热窗口 ${windowId} 完成`, details: { windowId } });
    return w;
  }

  consumeReservation(reservationId, input = {}) {
    const r = this.reservations.get(reservationId);
    if (!r) fail("NOT_FOUND", `预留不存在：${reservationId}`);
    const at = this._at(input.at);
    r.status = "consumed";
    r.consumedAt = at;
    r.updatedAt = at;
    this.log("reservation-consumed", { at, summary: `预留 ${reservationId}（区域 ${r.zoneId}）随实供核销`, details: { reservationId } });
    return r;
  }

  setReservationStatus(reservationId, status, input = {}) {
    const r = this.reservations.get(reservationId);
    if (!r) fail("NOT_FOUND", `预留不存在：${reservationId}`);
    const at = this._at(input.at);
    const previous = r.status;
    r.status = status;
    r.updatedAt = at;
    if (input.reason) r.statusReason = input.reason;
    this.log("reservation-status", { at, summary: `预留 ${reservationId} 状态 ${previous} → ${status}`, details: { reservationId, status, reason: input.reason ?? null } });
    return r;
  }

  setWindowStatus(windowId, status, input = {}) {
    const w = this.windows.get(windowId);
    if (!w) fail("NOT_FOUND", `供热窗口不存在：${windowId}`);
    const at = this._at(input.at);
    const previous = w.status;
    w.status = status;
    w.updatedAt = at;
    if (input.reason) w.statusReason = input.reason;
    this.log("window-status", { at, summary: `供热窗口 ${windowId} 状态 ${previous} → ${status}`, details: { windowId, status, reason: input.reason ?? null } });
    return w;
  }

  // -- 维护办理 -------------------------------------------------------------

  openWorkOrder(input) {
    const id = input.workOrderId ?? this.uid("WO");
    if (this.workOrders.has(id)) return this.workOrders.get(id);
    const at = this._at(input.at);
    const wo = {
      id,
      type: input.type ?? "maintenance", // isolation | sampling | trial_run | recovery | cleaning
      title: input.title ?? `${input.type ?? "维护"} ${id}`,
      actorId: input.actorId ?? "maintenance-operator",
      actorRole: input.actorRole ?? "maintenance_operator",
      targetDeviceIds: [...(input.targetDeviceIds ?? [])],
      loopId: input.loopId ?? null,
      controllerId: input.controllerId ?? null,
      targetComboId: input.targetComboId ?? null,
      reason: input.reason ?? "",
      status: "opened", // opened | isolated | sampled | trial_passed | trial_failed | recovered | closed | cancelled
      createdAt: at,
      updatedAt: at,
      isolation: null,
      sampleIds: [],
      trial: null,
      configConfirmation: null,
      recoveredAt: null,
      extensions: [],
      timeline: [{ at, action: "opened", by: wo_actor(input), note: input.reason ?? "" }],
    };
    this.workOrders.set(id, wo);
    this.log("maintenance-started", { at, actorId: wo.actorId, actorRole: wo.actorRole, summary: `维护工单 ${id}（${wo.type}）：${wo.title}`, details: { targetDeviceIds: wo.targetDeviceIds, reason: wo.reason } });
    return wo;
  }

  isolateWorkOrder(workOrderId, input = {}) {
    const wo = this._wo(workOrderId);
    const at = this._at(input.at);
    const deviceIds = input.deviceIds ?? wo.targetDeviceIds;
    if (!deviceIds.length) fail("INVALID", "隔离必须指定至少一台设备");
    for (const deviceId of deviceIds) {
      const device = this.devices.get(deviceId);
      if (!device) fail("NOT_FOUND", `设备不存在：${deviceId}`);
      device.status = "isolated";
      device.isolations.push({ workOrderId: wo.id, at, reason: input.reason ?? wo.reason, active: true });
    }
    wo.targetDeviceIds = [...new Set([...wo.targetDeviceIds, ...deviceIds])];
    wo.status = "isolated";
    wo.isolation = { deviceIds: [...deviceIds], at, reason: input.reason ?? wo.reason };
    wo.updatedAt = at;
    wo.timeline.push({ at, action: "isolated", note: deviceIds.join(",") });
    const impact = this.assessIsolation(wo.id, at);
    this.log("part-isolated", {
      at,
      actorId: input.actorId ?? wo.actorId,
      actorRole: input.actorRole ?? wo.actorRole,
      summary: `工单 ${wo.id} 隔离设备 ${deviceIds.join(",")}；剩余组合能否守住最低承诺见影响评估`,
      details: { deviceIds, impact },
    });
    return { wo, impact };
  }

  assessIsolation(workOrderId, t = this.clock.now) {
    const wo = this._wo(workOrderId);
    const isolated = new Set(wo.isolation?.deviceIds ?? wo.targetDeviceIds);
    const comboStates = listComboEvaluations(this, t).map((ev) => ({
      comboId: ev.comboId,
      label: ev.label,
      effectiveCapacity: ev.effectiveCapacity,
      physicallyFeasible: ev.physicallyFeasible,
      blockedByIsolation: ev.deviceStates.some((d) => isolated.has(d.deviceId) && !d.eligible),
      reasons: ev.blockers,
    }));
    const remaining = comboStates.filter((c) => c.physicallyFeasible);
    const blocked = comboStates.filter((c) => !c.physicallyFeasible);
    const minimumCoverage = [...this.commitments.values()]
      .filter((c) => this._signedBy(c, t))
      .map((c) => {
        const zone = this.zones.get(c.zoneId);
        const options = remaining
          .filter((c2) => (this.combos.get(c2.comboId).allowsZoneIds ?? []).includes(c.zoneId))
          .map((c2) => ({ comboId: c2.comboId, capacity: c2.effectiveCapacity, covers: c2.effectiveCapacity + 1e-9 >= c.amount }));
        const best = options.filter((o) => o.covers).sort((a, b) => b.capacity - a.capacity)[0] ?? null;
        return {
          commitmentId: c.id,
          zoneId: c.zoneId,
          minimum: c.amount,
          independentGuarantee: Boolean(zone?.independentGuarantee),
          deferrable: Boolean(zone?.allowsDelayedAdd),
          coverableByRemaining: Boolean(best),
          bestRemainingCombo: best,
          options,
        };
      });
    return { at: t, isolatedDeviceIds: [...isolated], blockedCombos: blocked, remainingCombos: remaining, minimumCoverage };
  }

  _signedBy(commitment, t) {
    return Number(commitment.signedAt) <= Number(t);
  }

  linkSampleToWorkOrder(workOrderId, input) {
    const wo = this._wo(workOrderId);
    const sample = this.recordSample({ ...input, workOrderId: wo.id });
    wo.sampleIds.push(sample.id);
    wo.status = wo.status === "opened" ? "sampled" : wo.status;
    return sample;
  }

  recordTrial(input) {
    const at = this._at(input.at);
    let wo = input.workOrderId ? this._wo(input.workOrderId) : null;
    if (!["passed", "failed"].includes(input.result)) fail("INVALID", "试运转结论必须是 passed/failed");
    const evidence = input.evidence ?? { note: input.note ?? "" };
    const trial = { at, result: input.result, evidence, configurationId: input.configurationId ?? wo?.targetComboId ?? null, messageId: input.messageId ?? null };
    if (wo) {
      wo.trial = trial;
      wo.status = input.result === "passed" ? "trial_passed" : "trial_failed";
      wo.updatedAt = at;
      wo.timeline.push({ at, action: "trial-run", note: `${input.result}${evidence.note ? `：${evidence.note}` : ""}` });
    }
    const comboId = trial.configurationId;
    if (comboId && this.combos.has(comboId)) {
      const combo = this.combos.get(comboId);
      if (input.result === "passed") {
        combo.proof.testedAt = at;
        combo.proof.testResult = "passed";
        combo.proof.trialEvidence = evidence;
      } else {
        combo.proof.testResult = "failed";
        combo.proof.failedAt = at;
        combo.proof.trialFailure = evidence;
        combo.proof.testedAt = null;
      }
    }
    this.log("trial-run-reported", {
      at,
      actorId: input.actorId ?? wo?.actorId,
      actorRole: input.actorRole ?? wo?.actorRole ?? "maintenance_operator",
      summary: `试运转 ${input.result}${comboId ? `（组合 ${comboId}）` : ""}`,
      details: trial,
    });
    return { trial, workOrder: wo };
  }

  confirmConfig(workOrderId, input = {}) {
    const wo = this._wo(workOrderId);
    const at = this._at(input.at);
    if (!input.configurationId) fail("INVALID", "configurationId 必填");
    wo.configConfirmation = {
      configurationId: input.configurationId,
      at,
      ref: input.confirmationRef ?? input.messageId ?? null,
      configHash: input.configHash ?? null,
      confirmedBy: input.confirmedBy ?? "field-control",
    };
    wo.updatedAt = at;
    wo.timeline.push({ at, action: "config-confirmed", note: input.configurationId });
    const combo = this.combos.get(input.configurationId);
    if (combo) combo.proof.configConfirmed = { at, ref: wo.configConfirmation.ref, configHash: wo.configConfirmation.configHash };
    this.log("config-confirmed", { at, actorId: input.actorId, actorRole: input.actorRole, summary: `工单 ${wo.id} 控制配置 ${input.configurationId} 已确认`, details: wo.configConfirmation });
    return wo.configConfirmation;
  }

  recoveryCheck(workOrderId, t = this.clock.now) {
    const wo = this._wo(workOrderId);
    return recoveryBlockers(this, wo, t);
  }

  recoverWorkOrder(workOrderId, input = {}) {
    const wo = this._wo(workOrderId);
    const at = this._at(input.at);
    const check = recoveryBlockers(this, wo, at);
    if (check.blockers.length) {
      fail("BLOCKED", `工单 ${workOrderId} 尚不满足恢复加入条件：${check.blockers.join("；")}`, { blockers: check.blockers, considerations: check.considerations });
    }
    for (const deviceId of wo.targetDeviceIds) {
      const device = this.devices.get(deviceId);
      if (!device) continue;
      for (const iso of device.isolations ?? []) {
        if (iso.workOrderId === wo.id && iso.active) {
          iso.active = false;
          iso.releasedAt = at;
        }
      }
      if (device.status === "isolated") device.status = device.qualificationStatus === "qualified" ? "available" : device.status;
    }
    wo.status = "recovered";
    wo.recoveredAt = at;
    wo.updatedAt = at;
    wo.timeline.push({ at, action: "recovered", note: "隔离解除；设备资格恢复，但实际组合仍以现场回执为准" });
    this.log("device-recovered", {
      at,
      actorId: input.actorId ?? wo.actorId,
      actorRole: input.actorRole ?? wo.actorRole,
      summary: `工单 ${wo.id} 恢复办理完成，设备解除隔离（不会自动切换实际组合）`,
      details: { considerations: check.considerations },
    });
    return { wo, considerations: check.considerations };
  }

  closeWorkOrder(workOrderId, input = {}) {
    const wo = this._wo(workOrderId);
    const at = this._at(input.at);
    if (!["recovered", "closed"].includes(wo.status)) {
      fail("CONFLICT", `工单 ${workOrderId} 当前状态 ${wo.status}，需先完成恢复办理才能关闭`);
    }
    wo.status = "closed";
    wo.updatedAt = at;
    wo.timeline.push({ at, action: "closed" });
    this.log("work-order-closed", { at, summary: `工单 ${workOrderId} 关闭` });
    return wo;
  }

  extendWorkOrder(workOrderId, input = {}) {
    const wo = this._wo(workOrderId);
    const at = this._at(input.at);
    wo.extensions.push({ at, until: input.until, reason: input.reason ?? "" });
    wo.updatedAt = at;
    this.log("maintenance-extended", { at, summary: `工单 ${workOrderId} 维护延期至 ${input.until}：${input.reason ?? ""}`, details: { until: input.until } });
    return wo;
  }

  _wo(workOrderId) {
    const wo = this.workOrders.get(workOrderId);
    if (!wo) fail("NOT_FOUND", `维护工单不存在：${workOrderId}`);
    return wo;
  }

  // -- 调度下发与控制器事实 ---------------------------------------------------

  issueCombination(input) {
    const c = this._controller(input.controllerId);
    const combo = this.combos.get(input.comboId);
    if (!combo) fail("NOT_FOUND", `组合不存在：${input.comboId}`);
    const at = this._at(input.at);
    const evaluation = evaluateCombo(this, combo, at);
    if (!evaluation.switchIssuable) {
      const missingProof = evaluation.blockers.some((r) => r.includes("实测") || r.includes("试运转"));
      fail(missingProof ? "PROOF_REQUIRED" : "BLOCKED", `组合 ${input.comboId} 当前不可下发：${evaluation.blockers.join("；") || "未知原因"}`, {
        comboId: combo.id,
        blockers: evaluation.blockers,
        evaluation,
      });
    }
    const previousExpected = c.expectedCombinationId;
    c.expectedCombinationId = combo.id; // 后台期望：与 actual 严格分离
    // 同一组合此前仍在排队/已送达未回执的命令被本次显式下发取代，避免重连后旧计划残留推送。
    for (const old of c.pendingCommands) {
      if (old.comboId === combo.id && ["queued", "delivered"].includes(old.status)) {
        old.status = "superseded";
        old.supersededAt = at;
      }
    }
    const command = {
      id: this.uid("CMD"),
      controllerId: c.controllerId,
      comboId: combo.id,
      issuedAt: at,
      status: c.online ? "delivered" : "queued",
      reason: input.reason ?? "",
      windowId: input.windowId ?? null,
      mode: input.mode ?? null,
      actorId: input.actorId ?? "energy-dispatcher",
    };
    c.pendingCommands.push(command);

    let plan = null;
    if (c.actualCombinationId !== combo.id) {
      plan = {
        id: this.uid("PLAN"),
        controllerId: c.controllerId,
        fromComboId: c.actualCombinationId,
        toComboId: combo.id,
        issuedAt: at,
        status: "pending-ack",
        mode: input.mode ?? (c.actualCombinationId ? "switch" : "initial"),
        windowId: input.windowId ?? null,
        commandId: command.id,
        segments: [
          c.actualCombinationId
            ? { comboId: c.actualCombinationId, startAt: c.actualSinceAt ?? at, endAt: null, status: "active" }
            : null,
          { comboId: combo.id, startAt: at, endAt: null, status: "issued" },
        ].filter(Boolean),
        ackedAt: null,
      };
      this.plans.set(plan.id, plan);
      command.planId = plan.id;
    }
    this.log("combination-issued", {
      at,
      actorId: input.actorId ?? "energy-dispatcher",
      actorRole: input.actorRole ?? "energy_dispatcher",
      summary: `后台下发期望组合 ${combo.id}（链路${c.online ? "在线" : "离线，命令入队"}）；设备实际仍为 ${c.actualCombinationId ?? "无"}`,
      details: { commandId: command.id, planId: plan?.id ?? null, previousExpected, expected: combo.id, actual: c.actualCombinationId },
    });
    return { command, plan, expectedCombinationId: c.expectedCombinationId, actualCombinationId: c.actualCombinationId };
  }

  applyControllerAck(input) {
    const c = this._controller(input.controllerId);
    const combo = this.combos.get(input.comboId);
    if (!combo) fail("NOT_FOUND", `组合不存在：${input.comboId}`);
    const at = this._at(input.at);
    c.online = true; // 回执到达平台即证明链路可通
    c.lastSeenAt = at;
    const device = this.devices.get(c.deviceId);
    if (device) device.online = true;

    combo.proof.ackedAt = at;
    combo.proof.ackMessageId = input.messageId ?? combo.proof.ackMessageId;

    const command = [...c.pendingCommands].reverse().find((cmd) => cmd.comboId === combo.id && ["queued", "delivered"].includes(cmd.status));
    if (command) {
      command.status = "acked";
      command.ackedAt = at;
    }

    let reconciliation = null;
    if (c.expectedCombinationId && c.expectedCombinationId !== combo.id) {
      reconciliation = this._openReconciliation(c, {
        at,
        type: "ack-mismatch",
        expected: c.expectedCombinationId,
        reportedActual: combo.id,
        summary: `现场回执实际组合 ${combo.id} 与后台期望 ${c.expectedCombinationId} 不一致`,
      });
    }

    // 设备事实：actual 永远以现场回执为准。
    c.actualCombinationId = combo.id;
    c.actualSinceAt = at;

    const plan = [...this.plans.values()]
      .filter((p) => p.controllerId === c.controllerId && p.toComboId === combo.id && p.status === "pending-ack")
      .sort((a, b) => b.issuedAt - a.issuedAt)[0];
    if (plan) {
      plan.status = "applied";
      plan.ackedAt = at;
      for (const seg of plan.segments) {
        if (seg.comboId !== combo.id && seg.endAt == null) {
          seg.endAt = at;
          seg.status = "done";
        }
        if (seg.comboId === combo.id) {
          seg.startAt = at;
          seg.endAt = null;
          seg.status = "active";
        }
      }
    } else {
      const extra = {
        id: this.uid("PLAN"),
        controllerId: c.controllerId,
        fromComboId: null,
        toComboId: combo.id,
        issuedAt: at,
        status: "applied",
        mode: "unsolicited-ack",
        segments: [{ comboId: combo.id, startAt: at, endAt: null, status: "active" }],
        ackedAt: at,
      };
      this.plans.set(extra.id, extra);
    }

    this.log("configuration-applied", {
      at,
      summary: `现场回执确认设备实际组合 → ${combo.id}`,
      details: { controllerId: c.controllerId, comboId: combo.id, messageId: input.messageId ?? null, reconciliationId: reconciliation?.id ?? null },
    });
    return { controller: c, reconciliation };
  }

  applyLocalAdjustment(input) {
    const c = this._controller(input.controllerId);
    const at = this._at(input.at);
    const adj = input.adjustment ?? {};
    const env = c.safetyEnvelope;
    if (!env?.confirmed) {
      fail("BLOCKED", `控制器 ${c.controllerId} 的安全包络未经确认，拒绝本地调整`, { adjustment: adj });
    }
    const type = adj.type;
    if (type === "setpoint") {
      const [min, max] = env.setpointRange ?? [0, 100];
      const value = Number(adj.value);
      if (Number.isNaN(value) || value < min || value > max) {
        fail("BLOCKED", `设定值 ${adj.value} 超出已确认包络范围 [${min},${max}]`, { adjustment: adj, envelope: env });
      }
    } else if (type === "combination") {
      if (!env.allowedCombinationIds.includes(adj.comboId)) {
        fail("BLOCKED", `本地切换组合 ${adj.comboId} 不在安全包络允许列表 ${env.allowedCombinationIds.join(",")}`, { adjustment: adj });
      }
      const combo = this.combos.get(adj.comboId);
      if (!combo) fail("NOT_FOUND", `组合不存在：${adj.comboId}`);
      const ev = evaluateCombo(this, combo, at);
      if (!ev.physicallyFeasible) fail("BLOCKED", `包络内组合 ${adj.comboId} 仍不满足物理条件：${ev.blockers.join("；")}`, { evaluation: ev });
    } else if (type === "device-action") {
      if (!env.allowedActions.includes(adj.action)) {
        fail("BLOCKED", `本地动作 ${adj.action} 不在安全包络允许动作 ${env.allowedActions.join(",")}`, { adjustment: adj });
      }
    } else {
      fail("INVALID", `未知本地调整类型：${type}`);
    }

    const record = { id: this.uid("ADJ"), at, source: "local-controller", ...adj, note: adj.note ?? "" };
    c.localAdjustments.push(record);
    this.adjustments.push(record);

    let reconciliation = null;
    if (type === "combination") {
      const comboId = adj.comboId;
      comboProofAck(this, comboId, at);
      if (c.expectedCombinationId && c.expectedCombinationId !== comboId) {
        reconciliation = this._openReconciliation(c, {
          at,
          type: "local-combination",
          expected: c.expectedCombinationId,
          reportedActual: comboId,
          summary: `离线/本地在包络内切换到 ${comboId}，与后台期望 ${c.expectedCombinationId} 不同`,
        });
      }
      c.actualCombinationId = comboId;
      c.actualSinceAt = at;
      const plan = {
        id: this.uid("PLAN"),
        controllerId: c.controllerId,
        fromComboId: c.actualCombinationId === comboId ? null : c.actualCombinationId,
        toComboId: comboId,
        issuedAt: at,
        status: "applied",
        mode: "local-envelope",
        segments: [{ comboId, startAt: at, endAt: null, status: "active" }],
        ackedAt: at,
      };
      this.plans.set(plan.id, plan);
    }
    this.log("local-adjustment", {
      at,
      summary: `控制器 ${c.controllerId} 在安全包络内执行本地调整：${type}`,
      details: record,
    });
    return { adjustment: record, reconciliation };
  }

  reportControllerState(input) {
    const c = this._controller(input.controllerId);
    const at = this._at(input.at);
    c.online = true;
    c.lastSeenAt = at;
    const device = this.devices.get(c.deviceId);
    if (device) device.online = true;
    for (const adj of input.adjustments ?? []) {
      const record = { id: adj.id ?? this.uid("ADJ"), at: adj.at ?? at, source: "local-controller-reported", ...adj };
      if (!c.localAdjustments.some((a) => a.id === record.id)) c.localAdjustments.push(record);
      if (!this.adjustments.some((a) => a.id === record.id)) this.adjustments.push(record);
    }
    const reportedActual = input.actualCombinationId ?? c.actualCombinationId;
    let reconciliation = null;
    if (reportedActual) c.actualCombinationId = reportedActual; // 本地状态报告是设备事实
    if (c.expectedCombinationId && reportedActual && c.expectedCombinationId !== reportedActual) {
      reconciliation = this._openReconciliation(c, {
        at,
        type: "reconnect-state",
        expected: c.expectedCombinationId,
        reportedActual,
        summary: `重连状态核对：后台期望 ${c.expectedCombinationId}，控制器本地实际 ${reportedActual}（含 ${(input.adjustments ?? []).length} 笔本地调整）`,
        localAdjustmentIds: (input.adjustments ?? []).map((a) => a.id),
      });
    }
    this.log("controller-state-reported", {
      at,
      summary: `控制器 ${c.controllerId} 重连上报本地状态，实际组合 ${reportedActual ?? "未知"}`,
      details: { reconciliationId: reconciliation?.id ?? null, adjustments: (input.adjustments ?? []).length },
    });
    return { controller: c, reconciliation };
  }

  _openReconciliation(c, payload) {
    const existing = [...this.reconciliations.values()].find(
      (r) => r.controllerId === c.controllerId && r.status === "conflict" && r.expected === payload.expected && r.reportedActual === payload.reportedActual,
    );
    if (existing) return existing;
    const rec = {
      id: this.uid("REC"),
      controllerId: c.controllerId,
      status: "conflict",
      createdAt: payload.at,
      resolvedAt: null,
      decision: null,
      ...payload,
    };
    this.reconciliations.set(rec.id, rec);
    this.log("reconciliation-opened", { at: payload.at, summary: payload.summary, details: { reconciliationId: rec.id } });
    return rec;
  }

  resolveReconciliation(reconciliationId, input = {}) {
    const rec = this.reconciliations.get(reconciliationId);
    if (!rec) fail("NOT_FOUND", `核对记录不存在：${reconciliationId}`);
    if (rec.status === "resolved") fail("CONFLICT", `核对记录 ${reconciliationId} 已闭合`);
    const at = this._at(input.at);
    const decision = input.decision;
    if (!["adopt-actual", "reissue-expected"].includes(decision)) fail("INVALID", "decision 必须是 adopt-actual 或 reissue-expected");
    rec.status = "resolved";
    rec.decision = decision;
    rec.resolvedAt = at;
    rec.resolutionNote = input.note ?? "";
    const c = this._controller(rec.controllerId);
    if (decision === "adopt-actual") {
      // 显式承认本地已完成事实：把后台期望校正为设备实际，并作废仍在排队的异组合命令。
      c.expectedCombinationId = rec.reportedActual;
      for (const cmd of c.pendingCommands) {
        if (["queued", "delivered"].includes(cmd.status) && cmd.comboId !== rec.reportedActual) {
          cmd.status = "cancelled-after-reconciliation";
          cmd.cancelledAt = at;
        }
      }
    }
    this.log("reconciliation-resolved", { at, actorId: input.actorId, actorRole: input.actorRole, summary: `核对 ${rec.id} 闭合：${decision}`, details: { decision, expected: c.expectedCombinationId, actual: c.actualCombinationId } });
    return rec;
  }

  // -- 热量计量代际 -----------------------------------------------------------

  registerMeter(input) {
    const meterId = input.meterId;
    if (!meterId) fail("INVALID", "meterId 必填");
    if (this.meters.has(meterId)) return this.meters.get(meterId);
    const meter = {
      meterId,
      label: input.label ?? meterId,
      loopId: input.loopId ?? null,
      deviceId: input.deviceId ?? meterId,
      siteId: input.siteId ?? null,
      currentGenerationId: null,
      registeredAt: this._at(input.at),
    };
    this.meters.set(meterId, meter);
    if (!this.devices.has(meterId)) {
      this.registerDevice({ deviceId: meterId, kind: "heat_meter", label: meter.label, loopId: meter.loopId, siteId: meter.siteId, at: meter.registeredAt });
    }
    const gen = this.openGeneration(meterId, { at: meter.registeredAt, reason: "installed", initialReading: input.initialReading ?? 0, epoch: input.epoch });
    meter.currentGenerationId = gen.id;
    this.log("meter-registered", { at: meter.registeredAt, summary: `热量表 ${meterId} 接入，开启计量代际 ${gen.id}` });
    return meter;
  }

  openGeneration(meterId, input = {}) {
    const meter = this._meter(meterId);
    const existing = [...this.generations.values()].filter((g) => g.meterId === meterId);
    const generationNo = existing.length + 1;
    const at = this._at(input.at);
    const gen = {
      id: input.generationId ?? `GEN-${meterId}-${generationNo}`,
      meterId,
      generationNo,
      epoch: input.epoch ?? `epoch-${meterId}-g${generationNo}`,
      reason: input.reason ?? "installed", // installed | replaced | reset
      startedAt: at,
      closedAt: null,
      initialReading: Number(input.initialReading ?? 0),
      closingReading: null,
      increments: [],
      total: 0,
      sequenceMax: 0,
    };
    this.generations.set(gen.id, gen);
    return gen;
  }

  resetMeter(input) {
    const meter = this._meter(input.meterId);
    const at = this._at(input.at);
    const current = this.generations.get(meter.currentGenerationId);
    if (current && current.closedAt == null) {
      current.closedAt = at;
      current.closingReading = input.oldReading ?? round2(current.initialReading + current.total);
      current.closeReason = input.reason ?? "reset";
    }
    const next = this.openGeneration(meter.meterId, {
      at,
      reason: input.reason ?? "reset",
      initialReading: input.newInitialReading ?? 0,
      epoch: input.newEpoch,
      generationId: input.newGenerationId,
    });
    meter.currentGenerationId = next.id;
    this.log("meter-generation-rotated", {
      at,
      summary: `热量表 ${meter.meterId} ${input.reason ?? "复位"}：${current?.id ?? "?"} → ${next.id}（新计量代际 ${next.epoch}）`,
      details: { oldGenerationId: current?.id ?? null, newGenerationId: next.id, oldTotal: current?.total ?? 0 },
    });
    return { previous: current, generation: next };
  }

  addHeatIncrement(input) {
    const meter = this._meter(input.meterId);
    const at = this._at(input.at);
    let gen = input.generationId ? this.generations.get(input.generationId) : null;
    if (!gen && input.deviceEpoch) {
      gen = [...this.generations.values()].find((g) => g.meterId === meter.meterId && g.epoch === input.deviceEpoch) ?? null;
    }
    if (!gen) gen = this.generations.get(meter.currentGenerationId);
    if (!gen) fail("NOT_FOUND", `热量表 ${meter.meterId} 没有可用计量代际`);
    if (input.messageId && gen.increments.some((i) => i.messageId === input.messageId)) {
      return { duplicate: true, generation: gen, increment: gen.increments.find((i) => i.messageId === input.messageId) };
    }
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 0) fail("INVALID", "热量增量必须是非负数值");
    const increment = {
      messageId: input.messageId ?? this.uid("HM"),
      at,
      amount: round2(amount),
      sequence: input.sequence ?? null,
      deviceEpoch: input.deviceEpoch ?? gen.epoch,
    };
    gen.increments.push(increment);
    gen.total = round2(gen.total + increment.amount);
    if (increment.sequence != null) gen.sequenceMax = Math.max(gen.sequenceMax, Number(increment.sequence));
    return { duplicate: false, generation: gen, increment };
  }

  recordZoneConsumption(input) {
    const zone = this.zones.get(input.zoneId);
    if (!zone) fail("NOT_FOUND", `用热区域不存在：${input.zoneId}`);
    const at = this._at(input.at);
    if (input.messageId && this.deliveries.some((d) => d.messageId === input.messageId)) {
      return { duplicate: true, delivery: this.deliveries.find((d) => d.messageId === input.messageId) };
    }
    const delivery = {
      id: this.uid("DLV"),
      zoneId: zone.id,
      amount: round2(Number(input.amount)),
      at,
      messageId: input.messageId ?? null,
      attributedCommitmentId: null,
      source: input.source ?? "zone-meter",
    };
    const candidates = [...this.commitments.values()].filter((c) => c.zoneId === zone.id && c.signedAt <= at);
    const due = candidates.find((c) => {
      const p = c.currentPeriod;
      return Number(p[0]) <= at && at < Number(p[1]);
    });
    const target = due ?? candidates.sort((a, b) => b.signedAt - a.signedAt)[0] ?? null;
    if (target) delivery.attributedCommitmentId = target.id;
    this.deliveries.push(delivery);
    this.log("consumption-observed", {
      at,
      summary: `区域 ${zone.id} 观测用热 ${delivery.amount}（归属承诺 ${delivery.attributedCommitmentId ?? "无"}）`,
      details: delivery,
    });
    return { duplicate: false, delivery };
  }

  _meter(meterId) {
    const m = this.meters.get(meterId);
    if (!m) fail("NOT_FOUND", `热量表不存在：${meterId}`);
    return m;
  }

  // -- 消息接入（信封契约 + messageId 去重 + 代际校验） -------------------------

  ingestMessage(envelope) {
    if (!envelope || typeof envelope !== "object") fail("INVALID", "消息封装必须是对象");
    const { envelopeId, messageId, operation } = envelope;
    if (!envelopeId || !messageId || !operation) fail("INVALID", "消息缺少 envelopeId/messageId/operation");
    if (this.envelopeIds.has(envelopeId)) return { accepted: false, duplicate: true, reason: "envelope-duplicate", messageId };
    if (this.messages.has(messageId)) {
      this.envelopeIds.add(envelopeId); // 新链路封装仍登记，但不产生第二份设备事实
      return { accepted: false, duplicate: true, reason: "messageId-redelivery", messageId, originalOperation: this.messages.get(messageId).operation };
    }
    const at = envelope.observedAt ?? envelope.at ?? this.clock.now;
    const stored = {
      envelopeId,
      messageId,
      deviceId: envelope.deviceId ?? null,
      deviceEpoch: envelope.deviceEpoch ?? null,
      reportedBy: envelope.reportedBy ?? null,
      operation,
      sequence: envelope.sequence ?? null,
      observedAt: at,
      receivedAt: envelope.receivedAt ?? null,
      payload: envelope.payload ?? {},
      ingestedAt: this.clock.now,
    };
    this.envelopeIds.add(envelopeId);
    this.messages.set(messageId, stored);

    const p = envelope.payload ?? {};
    const actor = { actorId: envelope.reportedBy ?? "device-simulator", actorRole: p.actorRole ?? "device" };
    let result = {};
    switch (operation) {
      case "controller_link":
      case "link_status":
        result = this.setControllerLink(p.controllerId ?? envelope.deviceId, p.online, { at, reason: p.reason });
        break;
      case "configuration_applied":
      case "device_ack":
        result = this.applyControllerAck({ controllerId: p.controllerId ?? envelope.deviceId, comboId: p.configuration ?? p.comboId, at, messageId, ...actor });
        break;
      case "local_adjustment":
        result = this.applyLocalAdjustment({ controllerId: p.controllerId ?? envelope.deviceId, at, adjustment: p.adjustment ?? p, ...actor });
        break;
      case "controller_state_report":
        result = this.reportControllerState({ controllerId: p.controllerId ?? envelope.deviceId, at, ...p, ...actor });
        break;
      case "heat_increment":
        result = this.addHeatIncrement({ meterId: p.meterId ?? envelope.deviceId, at, messageId, amount: p.amount ?? p.syntheticValue, generationId: p.generationId, deviceEpoch: envelope.deviceEpoch ?? p.deviceEpoch, sequence: envelope.sequence });
        break;
      case "heat_meter_reset":
      case "heat_meter_replaced":
      case "meter_reset":
        result = this.resetMeter({ meterId: p.meterId ?? envelope.deviceId, at, reason: p.reason ?? operation, newInitialReading: p.newInitialReading ?? p.initialReading ?? 0, oldReading: p.oldReading, newEpoch: p.newEpoch });
        break;
      case "medium_sampled":
        result = this.recordSample({ loopId: p.loopId, sampleId: p.sampleId, workOrderId: p.workOrderId, at, ...actor });
        break;
      case "medium_result":
      case "medium_test":
      case "alternate_test":
        result = this.recordMediumTest({ loopId: p.loopId, result: p.status ?? p.result, factor: p.factor, validFrom: p.validFrom, validUntil: p.validUntil, sampledAt: p.sampledAt, evidenceRef: p.evidenceRef ?? messageId, workOrderId: p.workOrderId, testId: p.testId, at, ...actor });
        break;
      case "trial_run_reported":
      case "trial_run":
        result = this.recordTrial({ workOrderId: p.workOrderId, configurationId: p.configuration ?? p.comboId, result: p.result ?? p.status, evidence: p.evidence ?? { note: p.note ?? p.syntheticValue?.toString?.() }, at, messageId, ...actor });
        break;
      case "maintenance_started":
        result = this.openWorkOrder({ workOrderId: p.workOrderId, type: p.type ?? "maintenance", title: p.title, targetDeviceIds: p.targetDeviceIds ?? (envelope.deviceId ? [envelope.deviceId] : []), loopId: p.loopId, controllerId: p.controllerId, targetComboId: p.targetComboId, reason: p.reason, at, ...actor });
        break;
      case "maintenance_isolated":
      case "part_isolated":
        result = this.isolateWorkOrder(p.workOrderId, { deviceIds: p.deviceIds ?? (envelope.deviceId ? [envelope.deviceId] : undefined), at, reason: p.reason ?? p.remainingLoad ? `剩余负荷口径：${p.remainingLoad}` : undefined, ...actor });
        break;
      case "outdoor_telemetry":
        result = this.reportOutdoor({ siteId: p.siteId, at, tempC: p.tempC, towerFactor: p.towerFactor, messageId });
        break;
      case "consumption_observed":
      case "consumption-observed":
      case "zone_consumption":
        result = this.recordZoneConsumption({ zoneId: p.zoneId ?? p.area, amount: p.amount ?? p.syntheticValue, at, messageId, source: operation });
        break;
      case "minimum_commitment_signed":
      case "minimum-commitment-signed":
        result = this.signMinimumCommitment({ zoneId: p.zoneId ?? p.area, amount: p.amount, at, messageId, ...actor });
        break;
      default:
        // 未知操作只登记消息事实，不产生业务状态（保留前向兼容）。
        this.log("message-received", { at, summary: `收到未路由消息 ${operation}（${messageId}）`, details: { operation } });
        result = { routed: false };
    }
    return { accepted: true, duplicate: false, messageId, operation, result };
  }

  // -- 查询聚合 -------------------------------------------------------------

  availableCombinations(at = this.clock.now) {
    return listComboEvaluations(this, at);
  }

  runningConfig(controllerId = null, at = this.clock.now) {
    const controllers = controllerId ? [this._controller(controllerId)] : [...this.controllers.values()];
    return controllers.map((c) => {
      const expectedCombo = c.expectedCombinationId ? this.combos.get(c.expectedCombinationId) : null;
      const actualCombo = c.actualCombinationId ? this.combos.get(c.actualCombinationId) : null;
      return {
        controllerId: c.controllerId,
        siteId: c.siteId,
        online: c.online,
        lastSeenAt: c.lastSeenAt,
        expectedCombinationId: c.expectedCombinationId,
        actualCombinationId: c.actualCombinationId,
        expectedActualDistinct: c.expectedCombinationId !== c.actualCombinationId,
        expectedEvaluation: expectedCombo ? evaluateCombo(this, expectedCombo, at) : null,
        actualEvaluation: actualCombo ? evaluateCombo(this, actualCombo, at) : null,
        safetyEnvelope: c.safetyEnvelope,
        pendingCommands: c.pendingCommands,
        localAdjustments: c.localAdjustments,
        openReconciliations: [...this.reconciliations.values()].filter((r) => r.controllerId === c.controllerId && r.status === "conflict"),
      };
    });
  }

  heatDelivered(filter = {}) {
    const meters = [...this.meters.values()]
      .filter((m) => !filter.meterId || m.meterId === filter.meterId)
      .map((m) => ({
        meterId: m.meterId,
        label: m.label,
        loopId: m.loopId,
        currentGenerationId: m.currentGenerationId,
        generations: [...this.generations.values()]
          .filter((g) => g.meterId === m.meterId && (!filter.generationId || g.id === filter.generationId))
          .map((g) => ({
            generationId: g.id,
            generationNo: g.generationNo,
            epoch: g.epoch,
            reason: g.reason,
            startedAt: g.startedAt,
            closedAt: g.closedAt,
            initialReading: g.initialReading,
            closingReading: g.closingReading,
            totalDelivered: g.total,
            incrementCount: g.increments.length,
            increments: g.increments,
          })),
      }));
    const zoneDeliveries = this.deliveries.filter((d) => !filter.zoneId || d.zoneId === filter.zoneId);
    return {
      at: this.clock.now,
      meters,
      zoneDeliveries,
      zoneDeliveredTotal: round2(zoneDeliveries.reduce((s, d) => s + d.amount, 0)),
    };
  }

  fulfillment(at = this.clock.now) {
    return fulfillmentReport(this, at);
  }

  nextAdjustment(at = this.clock.now, controllerId = null) {
    return nextAdjustableScope(this, at, controllerId);
  }

  snapshot(at = this.clock.now) {
    return {
      at,
      devices: [...this.devices.values()],
      loops: [...this.loops.values()],
      zones: [...this.zones.values()],
      controllers: this.runningConfig(null, at),
      combinations: this.availableCombinations(at),
      commitments: this.fulfillment(at).commitments,
      windows: [...this.windows.values()],
      reservations: [...this.reservations.values()],
      deferrals: [...this.deferrals.values()],
      workOrders: [...this.workOrders.values()],
      meters: this.heatDelivered().meters,
      zoneDeliveries: this.deliveries,
      restrictions: [...this.restrictions.values()],
      reconciliations: [...this.reconciliations.values()],
      continuityDeclarations: this.continuityDeclarations,
      nextAdjustment: this.nextAdjustment(at),
      ledger: this.getLedger(120),
      messageCount: this.messages.size,
    };
  }
}

function wo_actor(input) {
  return input.actorId ?? "maintenance-operator";
}

function comboProofAck(service, comboId, at) {
  const combo = service.combos.get(comboId);
  if (combo) combo.proof.ackedAt = combo.proof.ackedAt ?? at;
}
