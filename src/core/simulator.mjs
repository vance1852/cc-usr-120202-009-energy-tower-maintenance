// 本地控制器与热量表消息模拟。
// 模拟器只产生“合成设备消息封装”，所有事实仍由 EnergyService 按契约接入、去重和入账。
// 不连接真实设施、企业账号或外部服务。

let envelopeCounter = 0;
let messageCounter = 0;

export function resetSimCounters() {
  envelopeCounter = 0;
  messageCounter = 0;
}

export function makeEnvelope(operation, payload, options = {}) {
  envelopeCounter += 1;
  messageCounter += 1;
  const messageId = options.messageId ?? `msg-${operation}-${messageCounter}`;
  return {
    envelopeId: options.envelopeId ?? `env-${String(envelopeCounter).padStart(5, "0")}`,
    messageId,
    operation,
    deviceId: options.deviceId ?? payload?.controllerId ?? payload?.meterId ?? "SIM-DEVICE",
    deviceEpoch: options.deviceEpoch ?? payload?.deviceEpoch ?? null,
    reportedBy: options.reportedBy ?? "simulator",
    sequence: options.sequence ?? messageCounter,
    observedAt: options.observedAt ?? payload?.at ?? 0,
    receivedAt: options.receivedAt ?? (options.observedAt ?? payload?.at ?? 0) + 1,
    contractVersion: options.contractVersion ?? "drill-v1",
    payload,
  };
}

// 同一原始消息经不同链路再次到达：新封装、同一 messageId。
export function redeliver(envelope, options = {}) {
  envelopeCounter += 1;
  return {
    ...envelope,
    envelopeId: options.envelopeId ?? `env-redeliver-${envelopeCounter}`,
    receivedAt: options.receivedAt ?? Number(envelope.receivedAt) + 30,
    payload: { ...envelope.payload, redelivery: true },
  };
}

export class ControllerSimulator {
  constructor(controllerId, options = {}) {
    this.controllerId = controllerId;
    this.deviceId = options.deviceId ?? controllerId;
  }

  link(online, at, reason) {
    return makeEnvelope(
      "controller_link",
      { controllerId: this.controllerId, online, reason: reason ?? (online ? "模拟链路恢复" : "模拟控制器断网") },
      { deviceId: this.deviceId, observedAt: at },
    );
  }

  ackConfiguration(comboId, at, options = {}) {
    return makeEnvelope(
      "configuration_applied",
      { controllerId: this.controllerId, configuration: comboId, comboId, appliedAt: at, configHash: options.configHash ?? `hash-${comboId}` },
      { deviceId: this.deviceId, observedAt: at, messageId: options.messageId ?? `msg-ack-${comboId}-${at}` },
    );
  }

  stateReport(at, { actualCombinationId, adjustments = [], sequence = 1 }) {
    return makeEnvelope(
      "controller_state_report",
      { controllerId: this.controllerId, actualCombinationId, adjustments, sequence },
      { deviceId: this.deviceId, observedAt: at, messageId: `msg-state-${this.controllerId}-${at}` },
    );
  }

  localAdjustment(at, adjustment) {
    return makeEnvelope(
      "local_adjustment",
      { controllerId: this.controllerId, adjustment },
      { deviceId: this.deviceId, observedAt: at, messageId: `msg-local-${adjustment.type}-${at}` },
    );
  }
}

export class MeterSimulator {
  constructor(meterId) {
    this.meterId = meterId;
  }

  increment(amount, at, options = {}) {
    return makeEnvelope(
      "heat_increment",
      { meterId: this.meterId, amount, generationId: options.generationId ?? null },
      {
        deviceId: this.meterId,
        deviceEpoch: options.deviceEpoch ?? null,
        observedAt: at,
        messageId: options.messageId ?? `msg-heat-${this.meterId}-${at}-${amount}`,
        sequence: options.sequence ?? null,
      },
    );
  }

  reset(at, options = {}) {
    return makeEnvelope(
      options.reason === "replaced" ? "heat_meter_replaced" : "heat_meter_reset",
      {
        meterId: this.meterId,
        reason: options.reason ?? "reset",
        oldReading: options.oldReading ?? 0,
        newInitialReading: options.newInitialReading ?? 0,
        newEpoch: options.newEpoch ?? null,
      },
      { deviceId: this.meterId, observedAt: at, messageId: options.messageId ?? `msg-meter-reset-${this.meterId}-${at}` },
    );
  }
}

export class ZoneMeterSimulator {
  // 区域侧用热量观测（与热源表分开台账）。
  consumption(zoneId, amount, at, options = {}) {
    return makeEnvelope(
      "consumption_observed",
      { zoneId, area: zoneId, amount },
      { deviceId: options.zoneMeterId ?? `ZM-${zoneId}`, observedAt: at, messageId: options.messageId ?? `msg-cons-${zoneId}-${at}` },
    );
  }
}

// 便捷：顺序投递一批消息到服务，返回每条处理结果。
export async function deliverAll(service, envelopes) {
  const out = [];
  for (const env of envelopes) {
    out.push(await service.ingestMessage(env));
  }
  return out;
}
