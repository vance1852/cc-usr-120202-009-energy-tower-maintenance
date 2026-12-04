// 通用内核：逻辑时钟、领域错误、确定性 ID 与数值工具。
// 整个系统使用统一的演练时间轴（数值 t，单位由场景约定：handover 为“演练分钟”，
// 其整点事件以 hour*60 入轴；scenario-b 直接以 08:00 起的分钟入轴）。

export class Clock {
  constructor(now = 0) {
    this.now = now;
  }
  set(t) {
    this.now = Number(t);
    return this.now;
  }
  advance(delta) {
    this.now += Number(delta);
    return this.now;
  }
}

export const ErrorCode = Object.freeze({
  NOT_FOUND: "NOT_FOUND",
  INVALID: "INVALID",
  CONFLICT: "CONFLICT",
  FORBIDDEN: "FORBIDDEN",
  PROOF_REQUIRED: "PROOF_REQUIRED",
  BLOCKED: "BLOCKED",
  DUPLICATE: "DUPLICATE",
});

const HTTP_STATUS = {
  NOT_FOUND: 404,
  INVALID: 400,
  CONFLICT: 409,
  FORBIDDEN: 403,
  PROOF_REQUIRED: 409,
  BLOCKED: 409,
  DUPLICATE: 409,
};

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
  get httpStatus() {
    return HTTP_STATUS[this.code] ?? 400;
  }
}

export function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

export function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function spanContains(span, t) {
  if (!Array.isArray(span) || span.length !== 2) return false;
  const [start, end] = span;
  return Number(start) <= Number(t) && Number(t) < Number(end);
}

export function spansOverlap(a, b) {
  return Number(a[0]) < Number(b[1]) && Number(b[0]) < Number(a[1]);
}

// 半开区间 [start,end) 的最晚结束时间；用于“前笔实办交还设备”的边界计算。
export function spanEnd(span) {
  return Number(span?.[1] ?? 0);
}

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}
