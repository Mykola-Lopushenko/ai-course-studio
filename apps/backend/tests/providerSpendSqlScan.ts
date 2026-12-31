/**
 * A4-R3-4C.2.3. Test-only static SQL scanner for the provider-spend sources (F-F invariant).
 *
 * Extracts every Prisma raw-SQL template literal (`$queryRaw` / `$executeRaw`, with or without a generic argument, and with or
 * without a `Prisma.sql` wrapper), replaces `${...}` interpolations by a placeholder (nested templates, braces and strings
 * inside an interpolation are handled), removes comments, string literals and quoted identifiers, removes row-locking
 * clauses (`FOR [NO KEY] UPDATE`, `FOR [KEY] SHARE`, which are SELECT features and NOT mutations), and then classifies the
 * statement. A statement is a MUTATION when it contains INSERT INTO, UPDATE, DELETE FROM, MERGE INTO or TRUNCATE anywhere, which
 * covers CTE forms such as `WITH x AS (...) UPDATE ...` and `WITH x AS (INSERT ... RETURNING ...) SELECT ...`.
 *
 * Invariant: a mutation executed through `$queryRaw` must produce rows (a RETURNING clause AFTER the last mutation keyword);
 * every other mutation must use `$executeRaw` (affected-row count). The `...Unsafe` variants are never allowed.
 */
export type RawMethod = "queryRaw" | "executeRaw" | "queryRawUnsafe" | "executeRawUnsafe";
export interface RawSql {
  method: RawMethod;
  /** The template text with every interpolation replaced by `$n`; empty for the Unsafe variants. */
  sql: string;
  line: number;
  /** True when a `.$queryRaw`/`.$executeRaw` call was found but its SQL is NOT an inline template (cannot be inspected). */
  unparsed?: boolean;
}

/** Parses a template literal body starting AFTER the opening backtick. Returns the text and the index after the closing backtick. */
function readTemplate(src: string, start: number): { text: string; end: number } {
  let i = start;
  let out = "";
  let n = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      out += src.slice(i, i + 2);
      i += 2;
    } else if (ch === "`") {
      return { text: out, end: i + 1 };
    } else if (ch === "$" && src[i + 1] === "{") {
      i = skipInterpolation(src, i + 2);
      out += `$${++n}`;
    } else {
      out += ch;
      i++;
    }
  }
  throw new Error("unterminated template literal");
}
/** Skips the JavaScript expression of a `${...}`; `i` is just after the `{`. Returns the index after the matching `}`. */
function skipInterpolation(src: string, i: number): number {
  let depth = 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "`") i = readTemplate(src, i + 1).end;
    else if (ch === "'" || ch === '"') {
      i++;
      while (i < src.length && src[i] !== ch) i += src[i] === "\\" ? 2 : 1;
      i++;
    } else if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      i++;
      if (depth === 0) return i;
    } else i++;
  }
  throw new Error("unterminated interpolation");
}
/** Skips a balanced `<...>` generic argument starting at `i` (which must be `<`). */
function skipGeneric(src: string, i: number): number {
  const start = i;
  let depth = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "<") depth++;
    else if (ch === ">") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (ch === "`" || i - start > 600) throw new Error("not a generic argument");
    i++;
  }
  throw new Error("unterminated generic argument");
}

export function extractRawSql(source: string): RawSql[] {
  const found: RawSql[] = [];
  const re = /\$(queryRaw|executeRaw)(Unsafe)?\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const line = source.slice(0, m.index).split("\n").length;
    const method = `${m[1]}${m[2] ?? ""}` as RawMethod;
    if (m[2]) {
      found.push({ method, sql: "", line });
      continue;
    }
    let i = m.index + m[0].length;
    const ws = () => { while (/\s/.test(source[i] ?? "")) i++; };
    ws();
    if (source[i] === "<") {
      try { i = skipGeneric(source, i); } catch { i = -1; }
      if (i === -1) { if (source[m.index - 1] === ".") found.push({ method, sql: "", line, unparsed: true }); continue; }
      ws();
    }
    if (source[i] === "(") {
      i++;
      ws();
      if (source.startsWith("Prisma.sql", i)) {
        i += "Prisma.sql".length;
        ws();
      }
    }
    if (source[i] !== "`") {
      // A real call whose SQL is not an inline template (a variable, a builder) cannot be inspected: report it, never skip it.
      if (source[m.index - 1] === ".") found.push({ method, sql: "", line, unparsed: true });
      continue; // otherwise a mention in prose or a type position
    }
    const t = readTemplate(source, i + 1);
    found.push({ method, sql: t.text, line });
    re.lastIndex = t.end;
  }
  return found;
}

/** Removes comments, string literals and quoted identifiers, so keywords inside them can neither trigger nor hide anything. */
export function stripSqlNoise(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; ) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
    } else if (two === "/*") {
      const e = sql.indexOf("*/", i + 2);
      i = e === -1 ? sql.length : e + 2;
      out += " ";
    } else if (sql[i] === "'" || sql[i] === '"') {
      const q = sql[i]!;
      i++;
      while (i < sql.length) {
        if (sql[i] === q && sql[i + 1] === q) i += 2; // doubled quote escape
        else if (sql[i] === q) break;
        else i++;
      }
      i++;
      out += q === "'" ? "''" : '""';
    } else out += sql[i++];
  }
  return out.replace(/\s+/g, " ");
}

const LOCK_CLAUSE = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b(?:\s+OF\s+[A-Za-z_"][\w".]*(?:\s*,\s*[A-Za-z_"][\w".]*)*)?/gi;
const MUTATION = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE)\b/gi;

export interface SqlClass {
  mutation: boolean;
  /** A RETURNING clause appears AFTER the last mutation keyword (so the statement yields rows). */
  returningAfterMutation: boolean;
}
export function classifySql(sql: string): SqlClass {
  const clean = stripSqlNoise(sql).replace(LOCK_CLAUSE, " ");
  let lastMutation = -1;
  for (const m of clean.matchAll(MUTATION)) lastMutation = m.index!;
  if (lastMutation === -1) return { mutation: false, returningAfterMutation: false };
  let lastReturning = -1;
  for (const m of clean.matchAll(/\bRETURNING\b/gi)) lastReturning = m.index!;
  return { mutation: true, returningAfterMutation: lastReturning > lastMutation };
}

/** The F-F invariant. Returns a human-readable violation or null. */
export function sqlViolation(t: RawSql): string | null {
  if (t.unparsed) return `line ${t.line}: ${t.method} call with SQL that is not an inline template cannot be inspected`;
  if (t.method === "queryRawUnsafe" || t.method === "executeRawUnsafe") return `line ${t.line}: ${t.method} is not allowed`;
  if (t.method === "queryRaw") {
    const c = classifySql(t.sql);
    if (c.mutation && !c.returningAfterMutation) return `line ${t.line}: a mutation without RETURNING must use $executeRaw`;
  }
  return null;
}
