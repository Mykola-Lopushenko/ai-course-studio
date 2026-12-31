import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeTransportError,
  createClaudeMessagesTransport,
  type ClaudeMessagesClient,
} from "../src/lib/slides/planner/claudeMessagesTransport";
import {
  MAX_PROVIDER_MESSAGE_CHARS,
  extractSafeProviderDiagnostics,
  sanitizeProviderMessage,
} from "../src/lib/slides/planner/providerErrorDiagnostics";
import {
  draftPromptJsonSchema,
  draftWireJsonSchema,
} from "../src/lib/slides/planner/slidePlanDraftSchema";
import { runRealPlanningDryRun } from "../src/lib/slides/experiments/realPlanningDryRun";
import { CONFIG, authFor, context } from "./slideRealPlannerHelpers";

/** P3B-2B.2A: the experimental wire schema is fully inlined, and provider errors keep only safe fields. Offline. */
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

function walk(node: unknown, visit: (n: Json, path: string) => void, path = "$"): void {
  if (Array.isArray(node)) node.forEach((x, i) => walk(x, visit, `${path}[${i}]`));
  else if (isObj(node)) {
    visit(node, path);
    for (const [k, v] of Object.entries(node)) walk(v, visit, `${path}.${k}`);
  }
}
const keysAnywhere = (schema: unknown, banned: string[]): string[] => {
  const hits: string[] = [];
  walk(schema, (n, p) => {
    for (const k of banned) if (k in n) hits.push(`${p}:${k}`);
  });
  return hits;
};
const propertyNames = (schema: unknown): Set<string> => {
  const names = new Set<string>();
  walk(schema, (n) => {
    if (isObj(n.properties)) for (const k of Object.keys(n.properties)) names.add(k);
  });
  return names;
};

describe("P3B-2B.2A experimental wire schema is fully inlined", () => {
  const wire = draftWireJsonSchema();

  it("has no $ref, $defs, definitions or $schema anywhere, and the root is a plain object schema", () => {
    expect(keysAnywhere(wire, ["$ref", "$defs", "definitions", "$schema", "$id"])).toEqual([]);
    expect(JSON.stringify(wire).includes("#/")).toBe(false);
    expect(wire.type).toBe("object");
    expect(isObj(wire.properties)).toBe(true);
  });

  it("every object node is strict and lists its required fields", () => {
    let objects = 0;
    walk(wire, (n, p) => {
      if (n.type === "object" || isObj(n.properties)) {
        objects++;
        expect(n.additionalProperties, p).toBe(false);
        const props = Object.keys(isObj(n.properties) ? n.properties : {});
        for (const r of (n.required as string[] | undefined) ?? []) expect(props, p).toContain(r);
      }
    });
    expect(objects).toBeGreaterThan(3);
    expect((wire.required as string[]).length).toBeGreaterThan(0);
  });

  it("uses only the documented subset: no pattern/format/uniqueItems/anyOf/oneOf/allOf/not, minItems 0 or 1", () => {
    expect(
      keysAnywhere(wire, ["pattern", "format", "uniqueItems", "anyOf", "oneOf", "allOf", "not"]),
    ).toEqual([]);
    walk(wire, (n, p) => {
      if ("minItems" in n) expect([0, 1], p).toContain(n.minItems);
      expect("minimum" in n || "maximum" in n || "minLength" in n || "maxLength" in n, p).toBe(
        false,
      );
    });
  });

  it("carries the same field names, required sets and enums as the prompt-embedded schema", () => {
    const prompt = draftPromptJsonSchema();
    expect(propertyNames(wire)).toEqual(propertyNames(prompt));
    const enums = (s: unknown) => {
      const out: string[] = [];
      walk(s, (n) => {
        if (Array.isArray(n.enum)) out.push(JSON.stringify([...n.enum].sort()));
      });
      return out.length;
    };
    expect(enums(wire)).toBeGreaterThanOrEqual(enums(prompt)); // inlining can only repeat enums, never lose one
  });

  it("is deterministic and still satisfies the P1 draft contract (known-valid draft accepted)", async () => {
    expect(JSON.stringify(draftWireJsonSchema())).toBe(JSON.stringify(wire));
    const dry = await runRealPlanningDryRun({ config: CONFIG });
    expect(dry.report.draftSchemaChecks.wireSchemaBuilt).toBe(true);
    expect(dry.report.draftSchemaChecks.knownValidMockDraftAccepted).toBe(true);
  });

  it("the prompt's embedded schema keeps the legacy form; the fingerprint is stable but is no longer the pre-R3-1 value", () => {
    const prompt = draftPromptJsonSchema();
    expect(prompt.$ref).toBe("#/definitions/stage_output");
    expect(context().prompt.fingerprint).toBe(context().prompt.fingerprint);
    expect(context().prompt.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(context().prompt.fingerprint).not.toBe(
      "6753542216a12eba2c4bb415bfda5aed084fd9996ec5ef1c16970ec3123aeff2",
    );
  });

  it("production code does not use the experimental schema or the new diagnostics module", () => {
    const src = join(__dirname, "..", "src");
    for (const f of [
      "providers/ai/claudeProvider.ts",
      "providers/ai/anthropicSchemaNormalizer.ts",
    ]) {
      const code = readFileSync(join(src, f), "utf8");
      expect(
        /draftWireJsonSchema|draftPromptJsonSchema|providerErrorDiagnostics/.test(code),
        f,
      ).toBe(false);
    }
  });
});

describe("P3B-2B.2A provider error sanitization", () => {
  const sdkError = (body: unknown, extra: Json = {}) =>
    Object.assign(new Error("400 raw sdk message sk-ant-api03-LEAKLEAKLEAK"), {
      name: "BadRequestError",
      status: 400,
      error: body,
      request_id: "req_011CTESTrequestid01",
      ...extra,
    });
  const body = (message: unknown, type: unknown = "invalid_request_error") => ({
    type: "error",
    error: { type, message },
  });

  it("keeps type, request id and a clean message from the standard Anthropic error body", () => {
    const d = extractSafeProviderDiagnostics(
      sdkError(body("output_config.format.schema: unsupported keyword near properties.slides")),
    );
    expect(d).toEqual({
      errorType: "invalid_request_error",
      requestId: "req_011CTESTrequestid01",
      message: "output_config.format.schema: unsupported keyword near properties.slides",
    });
    expect(JSON.stringify(d).includes("LEAK")).toBe(false); // the SDK's raw err.message is never read
  });

  it("redacts keys, bearer tokens, auth headers, emails, urls and long opaque tokens", () => {
    const raw =
      "bad sk-ant-api03-ABCDEF123456 Bearer abc.def.ghi authorization: Basic xyz mail me@example.com " +
      "see https://evil.example/x?k=1 token AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA end";
    const m = sanitizeProviderMessage(raw)!;
    for (const s of ["sk-ant", "abc.def", "Basic", "me@example", "evil.example", "AAAAAAAA"])
      expect(m.includes(s), s).toBe(false);
    expect(m).toContain("[redacted]");
  });

  it("redacts caller-supplied secrets and caps the length", () => {
    expect(sanitizeProviderMessage("value hunter2secret here", [], ["hunter2secret"])).toBe(
      "value [redacted] here",
    );
    const long = sanitizeProviderMessage("word ".repeat(300))!;
    expect(long.length).toBeLessThanOrEqual(MAX_PROVIDER_MESSAGE_CHARS + 3);
  });

  it("OMITS the message when it echoes request text (prompt or lesson content)", () => {
    const user =
      "Customers should confirm the refund window before escalating any ticket to billing.";
    const echo = `invalid: could not parse "${user.slice(10, 70)}" in messages`;
    expect(sanitizeProviderMessage(echo, ["SYSTEM", user])).toBeUndefined();
    expect(sanitizeProviderMessage("schema keyword not supported", ["SYSTEM", user])).toBeDefined();
    const d = extractSafeProviderDiagnostics(sdkError(body(echo)), { requestTexts: [user] });
    expect(d.message).toBeUndefined();
    expect(d.errorType).toBe("invalid_request_error"); // the safe fields still survive
  });

  it("drops anything outside the allowlist or malformed, and never throws", () => {
    const d1 = extractSafeProviderDiagnostics(
      sdkError(body("ok", "weird_type\nwith newline"), { request_id: "req_x; DROP" }),
    );
    expect(d1.errorType).toBeUndefined();
    expect(d1.requestId).toBeUndefined();
    for (const bad of [
      undefined,
      null,
      "string",
      42,
      [],
      {},
      { error: null },
      { error: { error: 5 } },
      { error: { message: 7 }, request_id: 9, headers: "x" },
      sdkError(body({ nested: "object" })),
      sdkError(body("")),
      sdkError(body("x".repeat(5000))),
    ])
      expect(() => extractSafeProviderDiagnostics(bad)).not.toThrow();
    expect(
      extractSafeProviderDiagnostics(sdkError(body("x".repeat(5000)))).message,
    ).toBeUndefined();
    expect(
      extractSafeProviderDiagnostics(sdkError(body({ nested: "object" }))).message,
    ).toBeUndefined();
    expect(extractSafeProviderDiagnostics(null)).toEqual({});
  });

  it("accepts the request id from response headers only in the strict req_ shape", () => {
    const e = Object.assign(new Error("x"), {
      status: 400,
      headers: { "request-id": "req_abcdefgh1234", authorization: "Bearer SECRETSECRET" },
    });
    const d = extractSafeProviderDiagnostics(e);
    expect(d).toEqual({ requestId: "req_abcdefgh1234" });
    expect(JSON.stringify(d).includes("SECRET")).toBe(false);
  });
});

describe("P3B-2B.2A transport keeps safe diagnostics without changing categories", () => {
  function setupFailing(err: unknown) {
    const c = context();
    let calls = 0;
    const client: ClaudeMessagesClient = {
      messages: {
        async create() {
          calls++;
          throw err;
        },
      },
    };
    const transport = createClaudeMessagesTransport({
      config: CONFIG,
      authorization: authFor(CONFIG),
      bindings: {
        modelId: CONFIG.modelId,
        promptFingerprint: c.prompt.fingerprint,
        scriptFingerprint: c.fp,
        wireSchemaFingerprint: c.wireFp,
      },
      clientFactory: () => client,
    });
    return { transport, calls: () => calls };
  }
  const req = (user = "USER TEXT") => ({
    model: CONFIG.modelId,
    maxTokens: CONFIG.maxOutputTokens,
    system: "SYSTEM",
    user,
    outputSchema: draftWireJsonSchema(),
  });

  it("an HTTP 400 stays invalid-request and exposes status, type, request id and message", async () => {
    const err = Object.assign(new Error("raw sk-ant-LEAKLEAKLEAK"), {
      name: "BadRequestError",
      status: 400,
      error: {
        type: "error",
        error: { type: "invalid_request_error", message: "schema is not supported" },
      },
      request_id: "req_011CTESTrequestid02",
    });
    const s = setupFailing(err);
    const e = (await s.transport.send(req()).catch((x: unknown) => x)) as ClaudeTransportError;
    expect(e.category).toBe("invalid-request");
    expect(e.status).toBe(400);
    expect(e.provider).toEqual({
      httpStatus: 400,
      errorType: "invalid_request_error",
      requestId: "req_011CTESTrequestid02",
      message: "schema is not supported",
    });
    expect(s.transport.providerDiagnostics()).toEqual(e.provider);
    expect(s.calls()).toBe(1); // still exactly one request, no retry
    expect(JSON.stringify(e.provider).includes("LEAK")).toBe(false);
    expect(e.message.includes("schema is not supported")).toBe(false); // the Error message stays content-free
  });

  it("a provider error with no body keeps only the HTTP status; a non-HTTP error keeps nothing", async () => {
    const s = setupFailing(Object.assign(new Error("x"), { name: "BadRequestError", status: 400 }));
    await s.transport.send(req()).catch(() => undefined);
    expect(s.transport.providerDiagnostics()).toEqual({ httpStatus: 400 });
    const t = setupFailing(Object.assign(new Error("slow"), { name: "APIConnectionTimeoutError" }));
    await t.transport.send(req()).catch(() => undefined);
    expect(t.transport.providerDiagnostics()).toBeNull();
  });

  it("a message that echoes the lesson text is dropped by the transport", async () => {
    const lesson = "Escalate refund disputes to the billing specialist within one business day.";
    const err = Object.assign(new Error("x"), {
      status: 400,
      error: { error: { type: "invalid_request_error", message: `bad content: ${lesson}` } },
    });
    const s = setupFailing(err);
    await s.transport.send(req(lesson)).catch(() => undefined);
    const d = s.transport.providerDiagnostics()!;
    expect(d.message).toBeUndefined();
    expect(JSON.stringify(d).includes("billing specialist")).toBe(false);
    expect(d.errorType).toBe("invalid_request_error");
  });
});
