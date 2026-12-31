/**
 * Anthropic Messages API "Structured Outputs" (`output_config.format` with
 * `type: "json_schema"`) accepts a materially narrower dialect of JSON
 * Schema than `zod-to-json-schema` emits by default. Sending it the raw
 * output of `zodToJsonSchema()` fails hard with a 400, e.g.:
 *
 *   output_config.format.schema: For 'number' type, property 'minimum' is
 *   not supported
 *
 * Anthropic ships its own sanctioned normalizer for exactly this problem
 * (`transformJSONSchema` in newer `@anthropic-ai/sdk` releases; Python's
 * `transform_schema()`). This file is a small, local, pure-function
 * reimplementation of that same documented behavior, kept independent of
 * both Zod and the Anthropic SDK so it is trivial to unit test on its own
 * and so a pinned-SDK-version bump later can swap it out directly.
 *
 * IMPORTANT: this function only ever transforms the *outgoing wire JSON
 * Schema* handed to `output_config.format.schema`. It must never be used
 * in place of, or to derive, the Zod schema object used to `.safeParse()`
 * Claude's actual JSON response - that full, unmodified runtime validation
 * is the real enforcement of these constraints and is completely
 * unaffected by anything in this file. See claudeProvider.ts's call site.
 *
 * Documented per-keyword behavior implemented below:
 *  - `$ref`: kept as-is. When present, every other keyword on that same
 *    schema node is dropped (not merged/moved anywhere) - EXCEPT `$defs`/
 *    `definitions`, which are not an annotation *on* the referencing node
 *    but the shared dictionary a `$ref` points *into*, and so are always
 *    preserved/recursively transformed in their own right, whether or not
 *    `$ref` also appears on the same node (this matters in practice:
 *    `zodToJsonSchema()`'s default output is exactly
 *    `{ $ref: "#/definitions/X", definitions: {...}, $schema: "..." }` at
 *    the root - naively dropping *all* siblings of `$ref` would strip
 *    `definitions` and leave a dangling, unresolvable reference).
 *  - `$defs` / `definitions`: kept, each entry recursively transformed.
 *  - `type`: kept for plain schemas; dropped when `anyOf`/`oneOf`/`allOf`
 *    is present on the same node (those take precedence).
 *  - `anyOf`: kept, each branch recursively transformed; takes priority
 *    over `oneOf`/`allOf` if more than one is somehow present.
 *  - `oneOf`: renamed to `anyOf`, recursively transformed.
 *  - `allOf`: kept only if neither `anyOf` nor `oneOf` is present; each
 *    entry recursively transformed.
 *  - `description`, `title`: kept as-is. Every stripped-constraint note
 *    below is appended onto `description` (creating it if absent) so the
 *    model can still informally respect the constraint even though the
 *    API will no longer structurally enforce it.
 *  - `enum`, `const`: kept as-is (standard JSON Schema value-restriction
 *    keywords; not called out as unsupported anywhere in Anthropic's
 *    documented transform, and dropping them would silently weaken every
 *    literal/enum field in these schemas for no documented reason).
 *  - `properties`: each value recursively transformed.
 *  - `additionalProperties`: forced to `false` on every object schema,
 *    unconditionally, regardless of what the input said (`true`, a
 *    sub-schema, or omitted entirely) - Structured Outputs requires exact
 *    objects.
 *  - `required`: kept as-is.
 *  - `format` (string schemas only): kept only when it is one of
 *    `date-time`, `time`, `date`, `duration`, `email`, `hostname`, `uri`,
 *    `ipv4`, `ipv6`, `uuid`. Any other value is stripped and the fact is
 *    appended to `description`.
 *  - `items`: kept, recursively transformed (both the single-schema and
 *    tuple/array forms).
 *  - `minItems`: kept only when its value is `0` or `1`; any other value
 *    is stripped and appended to `description`.
 *  - `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
 *    `multipleOf`: unsupported - stripped, appended to `description`.
 *  - `minLength`, `maxLength`, `pattern`: unsupported - stripped, appended
 *    to `description`.
 *  - `maxItems`, `uniqueItems`: unsupported - stripped, appended to
 *    `description`.
 *  - `default`: unsupported - stripped, appended to `description`.
 *  - every other, unrecognized keyword: dropped (this function only ever
 *    copies forward keywords it explicitly recognizes above).
 */

/** Loose structural type for a JSON-Schema-shaped plain object or boolean. */
export type JsonSchema = boolean | { [key: string]: unknown };

const ALLOWED_STRING_FORMATS: ReadonlySet<string> = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);

/** Appends a parenthesized note onto a (possibly-absent) description. */
function appendDescriptionNote(out: Record<string, unknown>, note: string): void {
  const existing = typeof out.description === "string" ? out.description : undefined;
  out.description = existing ? `${existing} ${note}` : note;
}

function formatValueForNote(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function transformDefsContainer(input: Record<string, unknown>, key: "$defs" | "definitions", out: Record<string, unknown>): void {
  const defs = input[key];
  if (defs !== undefined && typeof defs === "object" && defs !== null && !Array.isArray(defs)) {
    const transformed: Record<string, unknown> = {};
    for (const [defName, defSchema] of Object.entries(defs as Record<string, unknown>)) {
      transformed[defName] = normalizeSchemaForAnthropic(defSchema as JsonSchema);
    }
    out[key] = transformed;
  }
}

/**
 * Recursively transforms a plain JSON-Schema-shaped value into the dialect
 * Anthropic's Structured Outputs API accepts. See the file-level doc
 * comment above for the exact, keyword-by-keyword behavior. Pure function:
 * never mutates `schema`, never imports Zod or the Anthropic SDK.
 */
export function normalizeSchemaForAnthropic(schema: JsonSchema): JsonSchema {
  // JSON Schema allows a bare boolean ("true"/"false") as a schema value
  // (e.g. for `additionalProperties`). Nothing to transform.
  if (typeof schema === "boolean") {
    return schema;
  }
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    // Defensive - not a valid schema node, pass through unchanged rather
    // than throwing from inside a recursive transform.
    return schema;
  }

  const input = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  // $defs / definitions are the shared dictionary a $ref points INTO, not
  // an annotation ON a $ref node - always preserved/transformed, whether
  // or not this same node also carries $ref (see file doc comment).
  transformDefsContainer(input, "$defs", out);
  transformDefsContainer(input, "definitions", out);

  if (typeof input.$ref === "string") {
    out.$ref = input.$ref;
    // Per Anthropic's documented behavior: every other sibling keyword on
    // a $ref node is dropped entirely (not merged/moved) - return now,
    // after $defs/definitions above have already been preserved.
    return out;
  }

  if (typeof input.description === "string") {
    out.description = input.description;
  }
  if (typeof input.title === "string") {
    out.title = input.title;
  }
  if ("enum" in input) {
    out.enum = input.enum;
  }
  if ("const" in input) {
    out.const = input.const;
  }

  const hasAnyOf = Array.isArray(input.anyOf);
  const hasOneOf = Array.isArray(input.oneOf);
  const hasAllOf = Array.isArray(input.allOf);

  if (hasAnyOf) {
    out.anyOf = (input.anyOf as JsonSchema[]).map(normalizeSchemaForAnthropic);
  } else if (hasOneOf) {
    // oneOf -> anyOf per Anthropic's documented behavior.
    out.anyOf = (input.oneOf as JsonSchema[]).map(normalizeSchemaForAnthropic);
  } else if (hasAllOf) {
    out.allOf = (input.allOf as JsonSchema[]).map(normalizeSchemaForAnthropic);
  }

  // `type` is dropped when anyOf/oneOf/allOf takes precedence; kept
  // otherwise (including array-of-types forms like ["string", "null"]).
  const takesPrecedence = hasAnyOf || hasOneOf || hasAllOf;
  if (!takesPrecedence && input.type !== undefined) {
    out.type = input.type;
  }

  const isObjectSchema = out.type === "object" || input.properties !== undefined;

  if (input.properties !== undefined && typeof input.properties === "object" && input.properties !== null) {
    const props: Record<string, unknown> = {};
    for (const [propName, propSchema] of Object.entries(input.properties as Record<string, unknown>)) {
      props[propName] = normalizeSchemaForAnthropic(propSchema as JsonSchema);
    }
    out.properties = props;
  }

  if (input.required !== undefined) {
    out.required = input.required;
  }

  // additionalProperties: forced to false, unconditionally, on every
  // object schema - regardless of whether the input said true, gave a
  // sub-schema, or omitted it entirely.
  if (isObjectSchema || input.additionalProperties !== undefined) {
    out.additionalProperties = false;
  }

  if (input.items !== undefined) {
    out.items = Array.isArray(input.items)
      ? (input.items as JsonSchema[]).map(normalizeSchemaForAnthropic)
      : normalizeSchemaForAnthropic(input.items as JsonSchema);
  }

  if (typeof input.format === "string") {
    if (ALLOWED_STRING_FORMATS.has(input.format)) {
      out.format = input.format;
    } else {
      appendDescriptionNote(out, `(format: ${input.format})`);
    }
  }

  if (typeof input.minItems === "number") {
    if (input.minItems === 0 || input.minItems === 1) {
      out.minItems = input.minItems;
    } else {
      appendDescriptionNote(out, `(minItems: ${input.minItems})`);
    }
  }

  const unsupportedNumericKeywords = [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
  ] as const;
  for (const keyword of unsupportedNumericKeywords) {
    if (input[keyword] !== undefined) {
      appendDescriptionNote(out, `(${keyword}: ${formatValueForNote(input[keyword])})`);
    }
  }

  const unsupportedStringKeywords = ["minLength", "maxLength", "pattern"] as const;
  for (const keyword of unsupportedStringKeywords) {
    if (input[keyword] !== undefined) {
      appendDescriptionNote(out, `(${keyword}: ${formatValueForNote(input[keyword])})`);
    }
  }

  const unsupportedArrayKeywords = ["maxItems", "uniqueItems"] as const;
  for (const keyword of unsupportedArrayKeywords) {
    if (input[keyword] !== undefined) {
      appendDescriptionNote(out, `(${keyword}: ${formatValueForNote(input[keyword])})`);
    }
  }

  if (input.default !== undefined) {
    // Unlike the keywords above (which are always numbers, or plain
    // descriptive strings such as a regex pattern), `default` can carry a
    // value of any JSON type - including a string. Always render it via
    // JSON.stringify (not formatValueForNote's string-passthrough) so the
    // hint preserves the value's exact literal/type, e.g. the string
    // "0" is distinguishable from the number 0 and from the boolean
    // false.
    appendDescriptionNote(out, `(default: ${JSON.stringify(input.default)})`);
  }

  return out;
}
