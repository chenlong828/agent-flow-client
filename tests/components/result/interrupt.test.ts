import { describe, expect, test } from "bun:test";
import {
  EXTERNAL_INTERRUPT_CODES,
  EXTERNAL_INTERRUPT_RULES,
  NETWORK_ERROR_TOKENS,
  classifyPromptFailure,
  matchesNetworkFailureText,
} from "../../../src/components/result/interrupt.ts";

describe("外部可续跑中断规则表（REQ-0115 §2.2）", () => {
  test("唯一闭集三个外部码与规则表顺序（认证失败 → 上游不可用 → 网络失败）", () => {
    expect([...EXTERNAL_INTERRUPT_CODES]).toEqual([
      "external_gateway_auth_failed",
      "external_upstream_unavailable",
      "external_network_failed",
    ]);
    expect(EXTERNAL_INTERRUPT_RULES.map((rule) => rule.code)).toEqual([...EXTERNAL_INTERRUPT_CODES]);
  });
});

describe("受限 HTTP JSON 信封（截图路径）", () => {
  const screenshotEnvelope =
    '-32603: Internal error: turn failed: 401: {"cause":"Full authentication is required to access this resource","code":"authentication_failed","httpStatus":401,"message":"Authentication failed","type":"authentication_error"}';

  test("截图式 401 + authentication_failed + authentication_error → external_gateway_auth_failed", () => {
    expect(classifyPromptFailure(screenshotEnvelope)).toBe("external_gateway_auth_failed");
    expect(classifyPromptFailure(screenshotEnvelope.replace("-32603: ", ""))).toBe("external_gateway_auth_failed");
    expect(classifyPromptFailure(screenshotEnvelope.replace("-32603: Internal error: ", ""))).toBe(
      "external_gateway_auth_failed",
    );
  });

  test("403 + permission_error / permission_denied → external_gateway_auth_failed", () => {
    expect(classifyPromptFailure('Internal error: turn failed: 403: {"type":"permission_error"}')).toBe(
      "external_gateway_auth_failed",
    );
    expect(classifyPromptFailure('turn failed: 403: {"code":"permission_denied"}')).toBe(
      "external_gateway_auth_failed",
    );
    // 状态优先于非认证 code：401 仍归认证失败。
    expect(classifyPromptFailure('turn failed: 401: {"code":"server_error","httpStatus":401}')).toBe(
      "external_gateway_auth_failed",
    );
  });

  test("408/429/5xx 与上游码/类型 → external_upstream_unavailable", () => {
    const cases: Array<[string, string]> = [
      ['turn failed: 429: {"type":"rate_limit_error"}', "external_upstream_unavailable"],
      ['Internal error: turn failed: 429: {"code":"rate_limit_exceeded","httpStatus":429}', "external_upstream_unavailable"],
      ['turn failed: 503: {"code":"service_unavailable","type":"server_error"}', "external_upstream_unavailable"],
      ['turn failed: 504: {}', "external_upstream_unavailable"],
      ['turn failed: 500: {"code":"api_error","type":"api_error"}', "external_upstream_unavailable"],
      ['turn failed: 408: {"code":"timeout"}', "external_upstream_unavailable"],
      ['turn failed: 599: {}', "external_upstream_unavailable"],
      ['turn failed: 429: {"code":"overloaded","type":"overloaded_error"}', "external_upstream_unavailable"],
      ['turn failed: 400: {"code":"overloaded"}', "external_upstream_unavailable"],
      ['turn failed: 400: {"type":"server_error"}', "external_upstream_unavailable"],
      ['turn failed: 400: {"code":"upstream_error"}', "external_upstream_unavailable"],
      ['turn failed: 400: {"code":"internal_server_error"}', "external_upstream_unavailable"],
    ];
    for (const [message, expected] of cases) {
      expect([message, classifyPromptFailure(message)]).toEqual([message, expected]);
    }
  });

  test("非认证/上游的 HTTP 状态、未知码与非法字段默认终止", () => {
    for (const message of [
      'Internal error: turn failed: 400: {"code":"invalid_request_error"}',
      'turn failed: 404: {"code":"not_found"}',
      'turn failed: 422: {"type":"validation_error"}',
      'turn failed: 400: {"code":"unknown_code","type":"unknown_type"}',
      "turn failed: 401",
      "turn failed: 500",
      "turn failed: 401: {not-json",
      'turn failed: 401: {"httpStatus":500,"code":"authentication_failed"}',
      'turn failed: 401: {"status":403,"type":"authentication_error"}',
      'turn failed: 400: {"code":"invalid_request_error","message":"ECONNREFUSED","cause":"fetch failed"}',
    ]) {
      expect([message, classifyPromptFailure(message)]).toEqual([message, null]);
    }
  });

  test("内联状态码与 JSON 状态一致时按字段映射；字段非法类型被忽略但状态仍可核验", () => {
    expect(classifyPromptFailure('turn failed: 401: {"status":401,"code":123,"type":false}')).toBe(
      "external_gateway_auth_failed",
    );
    expect(classifyPromptFailure('turn failed: 401: {"status":401,"type":"authentication_error"}')).toBe(
      "external_gateway_auth_failed",
    );
  });
});

describe("结构化 error.data 优先", () => {
  test("data 直接携带截图式字段（message 无 JSON）→ 外部码", () => {
    expect(
      classifyPromptFailure("-32603: Internal error", {
        httpStatus: 401,
        code: "authentication_failed",
        type: "authentication_error",
      }),
    ).toBe("external_gateway_auth_failed");
    expect(classifyPromptFailure("-32603: Internal error", { status: 403, type: "permission_error" })).toBe(
      "external_gateway_auth_failed",
    );
    expect(classifyPromptFailure("-32603: Internal error", { httpStatus: 429, type: "rate_limit_error" })).toBe(
      "external_upstream_unavailable",
    );
    expect(classifyPromptFailure("-32603: Internal error", { code: "overloaded" })).toBe(
      "external_upstream_unavailable",
    );
    expect(classifyPromptFailure("-32603: Internal error", { httpStatus: 503 })).toBe(
      "external_upstream_unavailable",
    );
  });

  test("data.upstream / data.details 等对象层嵌套字段可识别", () => {
    expect(
      classifyPromptFailure("Internal error", {
        upstream: { httpStatus: 401, code: "authentication_failed", type: "authentication_error" },
      }),
    ).toBe("external_gateway_auth_failed");
    expect(
      classifyPromptFailure("Internal error", {
        details: { status: 403, type: "permission_error" },
      }),
    ).toBe("external_gateway_auth_failed");
    expect(
      classifyPromptFailure("Internal error", {
        error: { upstream: { httpStatus: 504 } },
      }),
    ).toBe("external_upstream_unavailable");
    expect(
      classifyPromptFailure("Internal error", {
        upstream: { code: "ECONNRESET" },
      }),
    ).toBe("external_network_failed");
    expect(classifyPromptFailure("Internal error", { code: "fetch failed" })).toBe("external_network_failed");
  });

  test("结构化字段优先于消息信封：未命中不回退信封，命中不被消息覆盖", () => {
    const authEnvelope = 'turn failed: 401: {"code":"authentication_failed","httpStatus":401}';
    expect(classifyPromptFailure(authEnvelope, { httpStatus: 400 })).toBeNull();
    expect(classifyPromptFailure('turn failed: 500: {}', { httpStatus: 403 })).toBe("external_gateway_auth_failed");
  });

  test("data 非对象/字段非法/无核验字段时不单独分类", () => {
    for (const data of [
      "401",
      401,
      null,
      true,
      ["httpStatus"],
      { httpStatus: "401", status: "authentication_failed", code: 401, type: 123 },
      { foo: "bar" },
    ]) {
      expect(classifyPromptFailure("Internal error", data)).toBeNull();
    }
  });
});

describe("受限网络错误信封", () => {
  test("独立 token（词边界）→ external_network_failed", () => {
    expect(classifyPromptFailure("-32603: Internal error: turn failed: fetch failed".replace("fetch failed", "ENOTFOUND"))).toBe(
      "external_network_failed",
    );
    for (const token of NETWORK_ERROR_TOKENS) {
      expect([token, classifyPromptFailure(`-32603: Internal error: turn failed: request failed: ${token} (retry)`)])
        .toEqual([token, "external_network_failed"]);
    }
    expect(classifyPromptFailure('turn failed: connect ECONNREFUSED 127.0.0.1:443')).toBe("external_network_failed");
  });

  test("精确短句（trim + 忽略大小写整段相等）→ external_network_failed", () => {
    expect(classifyPromptFailure("-32603: Internal error: turn failed: fetch failed")).toBe("external_network_failed");
    expect(classifyPromptFailure("turn failed: socket hang up")).toBe("external_network_failed");
    expect(classifyPromptFailure("Internal error: turn failed: Network Error")).toBe("external_network_failed");
    expect(classifyPromptFailure("turn failed:   FETCH FAILED  ")).toBe("external_network_failed");
  });

  test("非信封文本、非独立 token、非精确短句默认终止", () => {
    for (const message of [
      "connect ECONNREFUSED 127.0.0.1:443",
      "turn failed: notECONNREFUSEDx",
      "turn failed: socket hang up (retry)",
      "turn failed: unknown network problem",
      "401 unauthorized from tool output",
      "model output mentions ECONNREFUSED",
    ]) {
      expect([message, classifyPromptFailure(message)]).toEqual([message, null]);
    }
    expect(matchesNetworkFailureText("xECONNRESETy")).toBe(false);
    expect(matchesNetworkFailureText("read ECONNRESET")).toBe(true);
  });
});
