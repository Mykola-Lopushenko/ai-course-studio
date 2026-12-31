/**
 * Test-only deterministic request -> response routing for the fake SDK boundary.
 *
 * Identity: the application-generated sentence-id prefix (`<scriptFingerprint8>-S###`), which is derived from the
 * script version id and is embedded in the request's <sentence_index>. It is stable per script version and does
 * not depend on invocation order, completion order, array position or timing. Routing is synchronous, so it can
 * never serialize concurrent invocations.
 *
 * Unknown identity (no registered prefix present) and ambiguous identity (more than one) throw explicitly.
 */
export class RequestRouter {
  private readonly bodies = new Map<string, string>();

  /** Registers the response body for one identity (the index's idPrefix). A duplicate registration throws. */
  register(idPrefix: string, body: string): void {
    if (!/^[0-9a-f]{8}$/i.test(idPrefix)) throw new Error(`RequestRouter: malformed id prefix ${JSON.stringify(idPrefix)}`);
    if (this.bodies.has(idPrefix)) throw new Error(`RequestRouter: duplicate registration for prefix ${idPrefix}`);
    this.bodies.set(idPrefix, body);
  }

  get size(): number { return this.bodies.size; }

  /** Returns the body registered for the single identity present in the request; throws for none or several. */
  route(request: unknown): string {
    const text = JSON.stringify(request);
    if (typeof text !== "string") throw new Error("RequestRouter: request is not serializable");
    const hits = [...this.bodies.keys()].filter((p) => text.includes(`"${p}-S`));
    if (hits.length === 0) throw new Error("RequestRouter: unknown request identity (no registered sentence-id prefix present)");
    if (hits.length > 1) throw new Error(`RequestRouter: ambiguous request identity (prefixes ${hits.join(", ")})`);
    return this.bodies.get(hits[0]!)!;
  }
}

/** The identity of an index: its sentence-id prefix, verified against its own sentence ids. */
export function identityOf(index: { idPrefix: string; sentences: ReadonlyArray<{ id: string }> }): string {
  const bad = index.sentences.find((s) => !s.id.startsWith(`${index.idPrefix}-S`));
  if (bad) throw new Error(`identityOf: sentence id ${bad.id} does not carry prefix ${index.idPrefix}`);
  return index.idPrefix;
}
