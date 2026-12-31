import { describe, it, expect } from "vitest";
import { normalizeSchemaForAnthropic } from "../src/providers/ai/anthropicSchemaNormalizer";

/**
 * Unit tests for providers/ai/anthropicSchemaNormalizer.ts - a pure,
 * standalone JSON-Schema-to-JSON-Schema transform, so every case here
 * exercises normalizeSchemaForAnthropic() directly with plain object
 * literals (no Zod, no zod-to-json-schema, no Anthropic SDK involved).
 * See claudeProvider.test.ts for the end-to-end regression test that
 * exercises this wired into the real provider call.
 */
describe("normalizeSchemaForAnthropic", () => {
  it("strips numeric minimum/maximum and appends them to description", () => {
    const result = normalizeSchemaForAnthropic({
      type: "number",
      minimum: 0,
      maximum: 100,
    });

    expect(result).not.toHaveProperty("minimum");
    expect(result).not.toHaveProperty("maximum");
    expect((result as { description: string }).description).toContain("minimum: 0");
    expect((result as { description: string }).description).toContain("maximum: 100");
  });

  it("strips exclusiveMinimum/exclusiveMaximum/multipleOf and appends them to description", () => {
    const result = normalizeSchemaForAnthropic({
      type: "number",
      exclusiveMinimum: 0,
      exclusiveMaximum: 10,
      multipleOf: 2,
    }) as { description: string };

    expect(result).not.toHaveProperty("exclusiveMinimum");
    expect(result).not.toHaveProperty("exclusiveMaximum");
    expect(result).not.toHaveProperty("multipleOf");
    expect(result.description).toContain("exclusiveMinimum: 0");
    expect(result.description).toContain("exclusiveMaximum: 10");
    expect(result.description).toContain("multipleOf: 2");
  });

  it("strips string minLength/maxLength/pattern and appends them to description", () => {
    const result = normalizeSchemaForAnthropic({
      type: "string",
      minLength: 3,
      maxLength: 50,
      pattern: "^[a-z]+$",
    }) as { description: string };

    expect(result).not.toHaveProperty("minLength");
    expect(result).not.toHaveProperty("maxLength");
    expect(result).not.toHaveProperty("pattern");
    expect(result.description).toContain("minLength: 3");
    expect(result.description).toContain("maxLength: 50");
    expect(result.description).toContain("pattern: ^[a-z]+$");
  });

  it("keeps minItems when it is 0 or 1", () => {
    expect(normalizeSchemaForAnthropic({ type: "array", minItems: 0, items: { type: "string" } })).toMatchObject({
      minItems: 0,
    });
    expect(normalizeSchemaForAnthropic({ type: "array", minItems: 1, items: { type: "string" } })).toMatchObject({
      minItems: 1,
    });
  });

  it("strips minItems when it is greater than 1 and appends it to description", () => {
    const result = normalizeSchemaForAnthropic({
      type: "array",
      minItems: 2,
      items: { type: "string" },
    }) as { description: string; minItems?: number };

    expect(result.minItems).toBeUndefined();
    expect(result.description).toContain("minItems: 2");
  });

  it("strips maxItems and uniqueItems and appends them to description", () => {
    const result = normalizeSchemaForAnthropic({
      type: "array",
      maxItems: 5,
      uniqueItems: true,
      items: { type: "string" },
    }) as { description: string };

    expect(result).not.toHaveProperty("maxItems");
    expect(result).not.toHaveProperty("uniqueItems");
    expect(result.description).toContain("maxItems: 5");
    expect(result.description).toContain("uniqueItems: true");
  });

  it("strips default and appends it to description", () => {
    const result = normalizeSchemaForAnthropic({ type: "string", default: "hello" }) as {
      description: string;
    };

    expect(result).not.toHaveProperty("default");
    expect(result.description).toContain('default: "hello"');
  });

  it("combines multiple stripped-constraint notes onto one description, preserving an existing description", () => {
    const result = normalizeSchemaForAnthropic({
      type: "string",
      description: "A short code.",
      minLength: 2,
      maxLength: 10,
    }) as { description: string };

    expect(result.description.startsWith("A short code.")).toBe(true);
    expect(result.description).toContain("minLength: 2");
    expect(result.description).toContain("maxLength: 10");
  });

  it("keeps an allowed format value", () => {
    const result = normalizeSchemaForAnthropic({ type: "string", format: "date-time" });
    expect(result).toMatchObject({ type: "string", format: "date-time" });
  });

  it("strips a disallowed format value and appends it to description", () => {
    const result = normalizeSchemaForAnthropic({ type: "string", format: "ipv4-cidr" }) as {
      description: string;
      format?: string;
    };

    expect(result.format).toBeUndefined();
    expect(result.description).toContain("format: ipv4-cidr");
  });

  it("forces additionalProperties to false on an object schema even when the input said true", () => {
    const result = normalizeSchemaForAnthropic({
      type: "object",
      properties: { a: { type: "string" } },
      additionalProperties: true,
    });
    expect(result).toMatchObject({ additionalProperties: false });
  });

  it("forces additionalProperties to false on an object schema when the input omitted it entirely", () => {
    const result = normalizeSchemaForAnthropic({
      type: "object",
      properties: { a: { type: "string" } },
    });
    expect(result).toMatchObject({ additionalProperties: false });
  });

  it("renames oneOf to anyOf and recursively transforms its branches", () => {
    const result = normalizeSchemaForAnthropic({
      oneOf: [
        { type: "string", minLength: 1 },
        { type: "number", minimum: 0 },
      ],
    }) as { oneOf?: unknown; anyOf: Array<{ description?: string }> };

    expect(result.oneOf).toBeUndefined();
    expect(result.anyOf).toHaveLength(2);
    expect(result.anyOf[0].description).toContain("minLength: 1");
    expect(result.anyOf[1].description).toContain("minimum: 0");
  });

  it("drops `type` when anyOf is present, but keeps anyOf's own recursively-transformed branches", () => {
    const result = normalizeSchemaForAnthropic({
      type: "string",
      anyOf: [{ type: "string" }, { type: "null" }],
    }) as { type?: unknown; anyOf: unknown[] };

    expect(result.type).toBeUndefined();
    expect(result.anyOf).toEqual([{ type: "string" }, { type: "null" }]);
  });

  it("keeps allOf only when neither anyOf nor oneOf is present", () => {
    const result = normalizeSchemaForAnthropic({
      allOf: [{ type: "string" }],
    }) as { allOf: unknown[] };
    expect(result.allOf).toEqual([{ type: "string" }]);

    const overridden = normalizeSchemaForAnthropic({
      anyOf: [{ type: "string" }],
      allOf: [{ type: "number" }],
    }) as { allOf?: unknown; anyOf: unknown[] };
    expect(overridden.allOf).toBeUndefined();
    expect(overridden.anyOf).toEqual([{ type: "string" }]);
  });

  it("recurses correctly into nested objects and arrays, applying every rule at every depth", () => {
    const result = normalizeSchemaForAnthropic({
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        tags: {
          type: "array",
          minItems: 3,
          items: { type: "string", maxLength: 20 },
        },
        nested: {
          type: "object",
          properties: {
            score: { type: "number", minimum: 0, maximum: 10 },
          },
        },
      },
      required: ["name"],
    }) as {
      properties: {
        name: { description: string };
        tags: { description: string; minItems?: number; items: { description: string } };
        nested: { additionalProperties: boolean; properties: { score: { description: string } } };
      };
      additionalProperties: boolean;
    };

    expect(result.additionalProperties).toBe(false);
    expect(result.properties.name.description).toContain("minLength: 1");
    expect(result.properties.tags.minItems).toBeUndefined();
    expect(result.properties.tags.description).toContain("minItems: 3");
    expect(result.properties.tags.items.description).toContain("maxLength: 20");
    expect(result.properties.nested.additionalProperties).toBe(false);
    expect(result.properties.nested.properties.score.description).toContain("minimum: 0");
    expect(result.properties.nested.properties.score.description).toContain("maximum: 10");
  });

  it("always recursively transforms $defs/definitions entries, independently of any $ref on the same node", () => {
    const result = normalizeSchemaForAnthropic({
      $ref: "#/definitions/widget",
      definitions: {
        widget: {
          type: "object",
          properties: { count: { type: "number", minimum: 0 } },
        },
      },
    }) as { $ref: string; definitions: { widget: { properties: { count: { description: string } } } } };

    expect(result.$ref).toBe("#/definitions/widget");
    expect(result.definitions.widget.properties.count.description).toContain("minimum: 0");
  });

  it("drops every sibling keyword next to a $ref, since Anthropic's documented behavior returns a $ref node as-is with siblings discarded (not merged)", () => {
    // Subtle edge case: zod-to-json-schema can in principle emit a $ref
    // alongside other annotation keywords (e.g. a `description` added at
    // the usage site of a reused sub-schema). Per Anthropic's documented
    // transform, those siblings are NOT preserved or merged onto the
    // referenced schema - they are simply dropped. $defs/definitions are
    // the one exception (tested separately above) because they are the
    // dictionary being pointed into, not an annotation on this node.
    const result = normalizeSchemaForAnthropic({
      $ref: "#/definitions/widget",
      description: "a widget reference",
      minLength: 5,
      type: "string",
    });

    expect(result).toEqual({ $ref: "#/definitions/widget" });
  });

  it("keeps enum and const values as-is", () => {
    expect(normalizeSchemaForAnthropic({ type: "string", enum: ["a", "b"] })).toMatchObject({
      enum: ["a", "b"],
    });
    expect(normalizeSchemaForAnthropic({ const: "fixed" })).toMatchObject({ const: "fixed" });
  });

  it("passes through a schema with none of the unsupported keywords unchanged in substance", () => {
    const result = normalizeSchemaForAnthropic({
      type: "object",
      title: "Thing",
      description: "A thing.",
      properties: { id: { type: "string" } },
      required: ["id"],
    });

    expect(result).toEqual({
      type: "object",
      title: "Thing",
      description: "A thing.",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    });
  });
});
