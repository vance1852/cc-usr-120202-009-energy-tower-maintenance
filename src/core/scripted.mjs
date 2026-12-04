// 声明式场景脚本回放器：fixtures/scenario-b.json 的 setup + timeline
// 逐条驱动 EnergyService（消息类步骤走 ingestMessage 契约链路）。
// HTTP 服务与 demo-second CLI 共用同一个 Player，保证“另一组场景”既可脚本演示也可交互查询。
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { EnergyService } from "./service.mjs";
import { Clock, DomainError } from "./kernel.mjs";
import { makeEnvelope, MeterSimulator } from "./simulator.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCENARIO_B_PATH = path.resolve(HERE, "../../fixtures/scenario-b.json");

export function loadScenarioB(file = SCENARIO_B_PATH) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function applySetup(service, script) {
  const s = script.setup ?? {};
  for (const loop of s.loops ?? []) service.registerLoop({ ...loop, at: 0 });
  for (const device of s.devices ?? []) service.registerDevice({ ...device, at: 0 });
  for (const meter of s.meters ?? []) service.registerMeter({ ...meter, at: 0 });
  for (const controller of s.controllers ?? []) service.registerController({ ...controller, at: 0 });
  for (const zone of s.zones ?? []) service.registerZone({ ...zone, at: 0 });
  for (const c of s.commitments ?? []) service.signMinimumCommitment({ ...c, at: c.at ?? 0 });
  for (const w of s.windows ?? []) service.createWindow({ ...w, at: 0, status: w.status ?? "proposed" });
  for (const combo of s.combinations ?? []) service.defineCombination({ ...combo, at: 0 });
  for (const mt of s.mediumTests ?? []) service.recordMediumTest({ ...mt, at: mt.at ?? 0 });
  for (const o of s.outdoor ?? []) service.reportOutdoor({ ...o, at: o.at ?? 0 });
}

export class ScriptedPlayer {
  constructor(script, options = {}) {
    this.script = script;
    this.service = options.service ?? new EnergyService({ clock: new Clock(0) });
    this.meters = new Map();
    this.applied = [];
    this.checkpoints = [];
    this.errors = [];
    applySetup(this.service, script);
    this.steps = (script.timeline ?? [])
      .map((step, index) => ({ ...step, _index: index }))
      .sort((a, b) => a.t - b.t || a._index - b._index);
    this.cursor = 0;
  }

  meter(meterId) {
    if (!this.meters.has(meterId)) this.meters.set(meterId, new MeterSimulator(meterId));
    return this.meters.get(meterId);
  }

  async advanceTo(target) {
    while (this.cursor < this.steps.length && Number(this.steps[this.cursor].t) <= Number(target)) {
      const step = this.steps[this.cursor];
      this.cursor += 1;
      await this._apply(step);
    }
    this.service.clock.set(Number(target));
    return this.status();
  }

  async runAll() {
    return this.advanceTo(Number.POSITIVE_INFINITY);
  }

  get nextStep() {
    return this.steps[this.cursor] ?? null;
  }

  status() {
    return {
      at: this.service.clock.now,
      appliedCount: this.applied.length,
      totalSteps: this.steps.length,
      nextStep: this.nextStep ? { t: this.nextStep.t, do: this.nextStep.do, name: this.nextStep.name ?? null } : null,
      checkpoints: this.checkpoints,
      errors: this.errors,
    };
  }

  _record(step, outcome) {
    const record = { index: step._index, t: step.t, do: step.do, name: step.name ?? null, ...outcome };
    this.applied.push(record);
    if (step.do === "checkpoint") this.checkpoints.push({ t: step.t, name: step.name, index: step._index });
    return record;
  }

  async _apply(step) {
    const service = this.service;
    service.clock.set(Number(step.t));
    try {
      await this._dispatch(step);
      this._record(step, { ok: true });
    } catch (error) {
      if (step.expectError && error instanceof DomainError && error.code === step.expectError) {
        this._record(step, { ok: true, expectedError: error.code, message: error.message, details: error.details });
        this.errors.push({ t: step.t, do: step.do, expected: step.expectError, code: error.code, message: error.message });
      } else {
        this._record(step, { ok: false, error: error.message, code: error.code ?? "ERROR" });
        this.errors.push({ t: step.t, do: step.do, code: error.code ?? "ERROR", message: error.message });
        throw error;
      }
    }
  }

  async _dispatch(step) {
    const s = this.service;
    const t = Number(step.t);
    switch (step.do) {
      case "checkpoint":
        return;

      case "link":
        return s.setControllerLink(step.controllerId ?? "CTRL-W", step.online, { at: t, reason: step.reason });

      case "outdoor":
        return s.reportOutdoor({ siteId: step.siteId ?? "SITE-W", at: t, tempC: step.tempC, towerFactor: step.towerFactor });

      case "issue":
        return s.issueCombination({
          controllerId: step.controllerId ?? "CTRL-W",
          comboId: step.comboId,
          at: t,
          mode: step.mode,
          reason: step.reason,
          actorRole: "energy_dispatcher",
          actorId: "dispatcher-west",
        });

      case "message": {
        const envelope = makeEnvelope(step.operation, step.payload ?? {}, {
          observedAt: t,
          messageId: step.messageId,
          envelopeId: step.envelopeId,
          deviceId: step.deviceId,
          deviceEpoch: step.deviceEpoch,
          reportedBy: step.reportedBy ?? "west-simulator",
        });
        return s.ingestMessage(envelope);
      }

      case "redeliver": {
        const original = s.messages.get(step.ofMessageId);
        if (!original) throw new DomainError("NOT_FOUND", `找不到原始 messageId：${step.ofMessageId}`);
        const envelope = makeEnvelope(original.operation, original.payload ?? {}, {
          observedAt: original.observedAt,
          messageId: original.messageId,
          envelopeId: step.envelopeId ?? `env-redeliver-${step.ofMessageId}-${t}`,
          deviceId: original.deviceId,
          deviceEpoch: original.deviceEpoch,
          reportedBy: original.reportedBy,
        });
        return s.ingestMessage(envelope);
      }

      case "meter-increment":
        return s.ingestMessage(
          this.meter(step.meterId).increment(step.amount, t, {
            messageId: step.messageId,
            sequence: step.sequence,
            deviceEpoch: step.deviceEpoch,
            generationId: step.generationId,
          }),
        );

      case "meter-reset":
        return s.ingestMessage(
          this.meter(step.meterId).reset(t, {
            reason: step.reason ?? "reset",
            oldReading: step.oldReading,
            newInitialReading: step.newInitialReading ?? 0,
            newEpoch: step.newEpoch,
            messageId: step.messageId,
          }),
        );

      case "open-wo":
        return s.openWorkOrder({
          workOrderId: step.workOrderId,
          type: step.type,
          title: step.title,
          targetDeviceIds: step.targetDeviceIds,
          loopId: step.loopId,
          controllerId: step.controllerId,
          targetComboId: step.targetComboId,
          reason: step.reason,
          at: t,
          actorId: "operator-west",
          actorRole: "maintenance_operator",
        });

      case "isolate":
        return s.isolateWorkOrder(step.workOrderId, { deviceIds: step.deviceIds, at: t, reason: step.reason, actorId: "operator-west" });

      case "sample":
        return s.linkSampleToWorkOrder(step.workOrderId, { loopId: step.loopId, sampleId: step.sampleId, at: t });

      case "medium-test":
        return s.recordMediumTest({ ...step, at: t });

      case "trial":
        return s.recordTrial({
          workOrderId: step.workOrderId,
          configurationId: step.configurationId,
          result: step.result,
          evidence: step.evidence,
          at: t,
          messageId: step.messageId,
          actorId: "operator-west",
          actorRole: "maintenance_operator",
        });

      case "confirm-config":
        return s.confirmConfig(step.workOrderId, {
          configurationId: step.configurationId,
          at: t,
          confirmationRef: step.confirmationRef,
          configHash: step.configHash,
          confirmedBy: "field-control-west",
        });

      case "recover":
        return s.recoverWorkOrder(step.workOrderId, { at: t, actorId: "operator-west" });

      case "close-wo":
        return s.closeWorkOrder(step.workOrderId, { at: t, actorId: "operator-west" });

      case "envelope":
        return s.confirmEnvelope(step.controllerId ?? "CTRL-W", step.envelope, { at: t, actorId: "service-manager-west", actorRole: "service_manager" });

      case "local-adjustment":
        return s.applyLocalAdjustment({ controllerId: step.controllerId ?? "CTRL-W", adjustment: step.adjustment, at: t, actorId: "controller-local" });

      case "state-report": {
        const envelope = makeEnvelope(
          "controller_state_report",
          {
            controllerId: step.controllerId ?? "CTRL-W",
            actualCombinationId: step.actualCombinationId,
            adjustments: step.adjustments ?? [],
            sequence: step.sequence,
          },
          { observedAt: t, messageId: step.messageId ?? `msg-state-${t}`, envelopeId: step.envelopeId ?? `env-state-${t}`, deviceId: step.controllerId ?? "CTRL-W" },
        );
        return s.ingestMessage(envelope);
      }

      case "resolve-latest-rec": {
        const rec = [...s.reconciliations.values()]
          .filter((r) => r.controllerId === (step.controllerId ?? "CTRL-W") && r.status === "conflict")
          .sort((a, b) => b.createdAt - a.createdAt)[0];
        if (!rec) throw new DomainError("NOT_FOUND", "没有未闭合的核对记录");
        return s.resolveReconciliation(rec.id, { decision: step.decision, at: t, note: step.note, actorId: "dispatcher-west", actorRole: "energy_dispatcher" });
      }

      case "register-device":
        return s.registerDevice({ ...step, at: t });

      case "define-combo":
        return s.defineCombination({ ...step, at: t });

      case "register-zone":
        return s.registerZone({ ...step, at: t });

      case "sign-commitment":
        return s.signMinimumCommitment({ ...step, at: t, actorRole: "energy_dispatcher" });

      case "defer":
        return s.acceptDeferral({ ...step, at: t, actorRole: "energy_dispatcher" });

      case "declare-restriction":
        return s.declareRestriction({ ...step, at: t, actorRole: "energy_dispatcher" });

      case "resolve-restriction":
        return s.resolveRestriction(step.restrictionId, { status: step.status, resolution: step.resolution, at: t });

      case "window":
        return s.createWindow({ ...step, at: t });

      case "complete-window":
        return s.completeWindow(step.windowId, { at: t });

      case "reservation":
        return s.createReservation({ ...step, at: t });

      case "consumption":
        return s.recordZoneConsumption({ zoneId: step.zoneId, amount: step.amount, at: t, messageId: step.messageId });

      default:
        throw new DomainError("INVALID", `脚本步骤类型未知：${step.do}`);
    }
  }
}
