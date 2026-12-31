import { describe, expect, it } from "vitest";
import {
  checkDedicatedProviderSpendDbUrl,
  checkDedicatedSlidePlanDbUrl,
  checkDisposableDbUrl,
  evaluateOptIn,
  isDedicatedProviderSpendDbName,
  isDedicatedSlidePlanDbName,
  isDisposableDbName,
} from "./providerSpendDbGuard";

/** A4-R3-4C.2.2. OFFLINE tests of the ONE shared disposable-database guard (no connection is ever made). */
const url = (db: string, host = "localhost") => `postgresql://user:SECRETPW@${host}:5432/${db}`;

describe("generic disposable guard (shared by the 4C.1 foundation, hardening and multi-session suites)", () => {
  it.each(["slideplan_r3_test", "provider_spend_r3_test", "x_scratch", "my-disposable-db", "app_test"])("accepts %s on loopback", (db) => {
    expect(checkDisposableDbUrl(url(db)).ok).toBe(true);
  });
  it.each(["localhost", "127.0.0.1", "[::1]"])("accepts loopback host %s", (h) => {
    expect(checkDisposableDbUrl(url("a_test", h)).ok).toBe(true);
  });
  it.each(["ai_course_builder", "postgres", "latest", "contest", "attestation", "testing", "protest_db", "Test1", ""])("rejects non-disposable name %j", (db) => {
    expect(checkDisposableDbUrl(url(db)).ok).toBe(false);
  });
  it.each(["example.com", "10.0.0.5", "db.internal", "0.0.0.0", "localhost.evil.com", "127.0.0.1.evil.com"])("rejects non-loopback host %s", (h) => {
    expect(checkDisposableDbUrl(url("a_test", h)).ok).toBe(false);
  });
  it("rejects host overrides, multiple hosts, userinfo tricks and extra path segments", () => {
    expect(checkDisposableDbUrl("postgresql://u:p@localhost:5432/a_test?host=prod.example.com").ok).toBe(false);
    expect(checkDisposableDbUrl("postgresql://u:p@localhost:5432/a_test?hostaddr=10.1.1.1").ok).toBe(false);
    expect(checkDisposableDbUrl("postgresql://u:p@localhost:5432/a_test?service=prod").ok).toBe(false);
    expect(checkDisposableDbUrl("postgresql://u:p@localhost,prod.example.com:5432/a_test").ok).toBe(false);
    expect(checkDisposableDbUrl("postgresql://localhost@prod.example.com:5432/a_test").ok).toBe(false);
    expect(checkDisposableDbUrl("postgresql://u:p@localhost:5432/a_test/other").ok).toBe(false);
    expect(checkDisposableDbUrl("postgresql://u:p@localhost:5432").ok).toBe(false);
  });
  it("rejects other protocols and unparseable text", () => {
    expect(checkDisposableDbUrl("mysql://localhost/a_test").ok).toBe(false);
    expect(checkDisposableDbUrl("http://localhost/a_test").ok).toBe(false);
    expect(checkDisposableDbUrl("not a url").ok).toBe(false);
  });
  it("rejection reasons never echo the URL, user or password", () => {
    for (const u of [url("ai_course_builder"), url("a_test", "db.internal"), "postgresql://u:SECRETPW@localhost,x:5432/a_test"]) {
      const r = checkDisposableDbUrl(u);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).not.toMatch(/SECRETPW|user:|ai_course_builder|db\.internal/);
    }
  });
  it("the disposable-name predicate needs a delimited word", () => {
    expect(isDisposableDbName("a_test")).toBe(true);
    expect(isDisposableDbName("atest")).toBe(false);
    expect(isDisposableDbName("a b_test")).toBe(false);
  });
});

describe("dedicated provider-spend guard (the committed-fixture multi-session suite)", () => {
  it.each(["provider_spend_r3_test", "provider_spend_r3_test_a1", "provider_spend_r12_test_2026_11"])("accepts %s", (db) => {
    expect(isDedicatedProviderSpendDbName(db)).toBe(true);
    expect(checkDedicatedProviderSpendDbUrl(url(db)).ok).toBe(true);
  });
  it.each(["slideplan_r3_test", "ai_course_builder", "provider_spend_test", "provider_spend_r3", "provider_spend_r3_test_", "provider_spend_r3_testx", "xprovider_spend_r3_test", "provider_spend_r3_test-a", "Provider_Spend_r3_test"])("rejects %s", (db) => {
    expect(isDedicatedProviderSpendDbName(db)).toBe(false);
  });
  it("slideplan_r3_test passes the generic guard but is REFUSED by the dedicated guard", () => {
    expect(checkDisposableDbUrl(url("slideplan_r3_test")).ok).toBe(true);
    const r = checkDedicatedProviderSpendDbUrl(url("slideplan_r3_test"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).not.toMatch(/SECRETPW|slideplan/);
  });
  it("the dedicated guard still enforces every generic rule (loopback, no overrides)", () => {
    expect(checkDedicatedProviderSpendDbUrl(url("provider_spend_r3_test", "db.internal")).ok).toBe(false);
    expect(checkDedicatedProviderSpendDbUrl("postgresql://u:p@localhost:5432/provider_spend_r3_test?host=x").ok).toBe(false);
  });
});

describe("opt-in evaluation: unset is skipped, supplied-but-invalid FAILS VISIBLY", () => {
  it.each([undefined, "", "   "])("unset or blank %j: not enabled, not rejected (suite skipped)", (v) => {
    expect(evaluateOptIn(v)).toMatchObject({ enabled: false, rejected: false });
  });
  it("a valid URL enables with the database name", () => {
    expect(evaluateOptIn(url("provider_spend_r3_test"), checkDedicatedProviderSpendDbUrl)).toMatchObject({ enabled: true, rejected: false, dbName: "provider_spend_r3_test" });
  });
  it("an invalid supplied URL is REJECTED (never silently skipped), with no URL echoed", () => {
    const o = evaluateOptIn(url("ai_course_builder"));
    expect(o).toMatchObject({ enabled: false, rejected: true, url: "", dbName: "" });
    expect(o.reason.length).toBeGreaterThan(0);
    expect(o.reason).not.toMatch(/SECRETPW/);
    expect(evaluateOptIn(url("slideplan_r3_test"), checkDedicatedProviderSpendDbUrl)).toMatchObject({ enabled: false, rejected: true });
    expect(evaluateOptIn("garbage")).toMatchObject({ rejected: true });
  });
});

describe("dedicated slide-plan guard (generation and offline-execution PostgreSQL suites) - A4-R3-4C.3.4", () => {
  const ALL = [checkDisposableDbUrl, checkDedicatedProviderSpendDbUrl, checkDedicatedSlidePlanDbUrl];
  it.each(["slideplan_r3_c3_test", "slideplan_r3_c3_test_b", "slideplan_r12_c4_test_2026_11"])("accepts %s", (db) => {
    expect(isDedicatedSlidePlanDbName(db)).toBe(true);
    expect(checkDedicatedSlidePlanDbUrl(url(db)).ok).toBe(true);
    expect(evaluateOptIn(url(db), checkDedicatedSlidePlanDbUrl)).toMatchObject({ enabled: true, rejected: false, dbName: db });
  });
  it.each(["localhost", "127.0.0.1", "[::1]"])("accepts IPv4 and IPv6 loopback host %s", (h) => {
    expect(checkDedicatedSlidePlanDbUrl(url("slideplan_r3_c3_test", h)).ok).toBe(true);
  });
  it.each([
    "ai_course_builder", "postgres", "slideplan_r3_test", "slide_plan_test", "provider_spend_r3_test", "provider_spend_r3_test_a2",
    "slideplan_r3_c3", "slideplan_r3_c3_test_", "slideplan_r3_c3_testx", "xslideplan_r3_c3_test", "slideplan_r3_c3_test-a",
    "Slideplan_r3_c3_test", "SLIDEPLAN_R3_C3_TEST", "slideplan_rX_c3_test", "slideplan_r3_cX_test", "ai_course_builder_test", "a_test", "",
  ])("rejects misleading, application or other-suite name %j", (db) => {
    expect(isDedicatedSlidePlanDbName(db)).toBe(false);
    expect(checkDedicatedSlidePlanDbUrl(url(db)).ok).toBe(false);
  });
  it("the two dedicated policies are disjoint, and the provider-spend policy still refuses every slide-plan name", () => {
    for (const db of ["slideplan_r3_c3_test", "slideplan_r3_c3_test_b"]) expect(checkDedicatedProviderSpendDbUrl(url(db)).ok).toBe(false);
    for (const db of ["provider_spend_r3_test_a2", "provider_spend_r3_test_c3"]) expect(checkDedicatedSlidePlanDbUrl(url(db)).ok).toBe(false);
  });
  it("the application database is rejected by every policy", () => {
    for (const check of ALL) for (const host of ["localhost", "127.0.0.1", "[::1]"]) expect(check(url("ai_course_builder", host)).ok).toBe(false);
  });
  it.each(["example.com", "10.0.0.5", "db.internal", "0.0.0.0", "localhost.evil.com", "127.0.0.1.evil.com", "[2001:db8::1]"])("rejects remote host %s", (h) => {
    for (const check of [checkDedicatedSlidePlanDbUrl, checkDedicatedProviderSpendDbUrl]) expect(check(url("slideplan_r3_c3_test", h)).ok).toBe(false);
    expect(checkDedicatedProviderSpendDbUrl(url("provider_spend_r3_test_a2", h)).ok).toBe(false);
  });
  it.each(["host", "hostaddr", "service", "socket", "dbname", "database", "port", "HOST", "Dbname", "Socket"])("rejects the routing override ?%s= under every policy", (k) => {
    for (const [check, db] of [[checkDedicatedSlidePlanDbUrl, "slideplan_r3_c3_test"], [checkDedicatedProviderSpendDbUrl, "provider_spend_r3_test_a2"], [checkDisposableDbUrl, "a_test"]] as const) {
      const r = check(`postgresql://u:SECRETPW@localhost:5432/${db}?${k}=elsewhere`);
      expect(r.ok, `${db} ${k}`).toBe(false);
      if (!r.ok) expect(r.reason).not.toMatch(/SECRETPW|elsewhere/);
    }
  });
  it("harmless pool parameters are still accepted (the suites add connection_limit and pool_timeout themselves)", () => {
    expect(checkDedicatedSlidePlanDbUrl("postgresql://u:p@localhost:5432/slideplan_r3_c3_test?connection_limit=1&pool_timeout=30").ok).toBe(true);
  });
  it("rejects multi-host, userinfo tricks, extra path segments, a missing database, other protocols and unparseable text", () => {
    for (const bad of [
      "postgresql://u:p@localhost,prod.example.com:5432/slideplan_r3_c3_test",
      "postgresql://localhost@prod.example.com:5432/slideplan_r3_c3_test",
      "postgresql://u:p@localhost:5432/slideplan_r3_c3_test/other",
      "postgresql://u:p@localhost:5432",
      "postgresql://u:p@localhost:5432/",
      "mysql://localhost/slideplan_r3_c3_test",
      "http://localhost/slideplan_r3_c3_test",
      "not a url",
      "",
    ])
      expect(checkDedicatedSlidePlanDbUrl(bad).ok, bad).toBe(false);
  });
  it("rejects encoded or malformed database-name components", () => {
    for (const bad of ["postgresql://u:p@localhost:5432/slideplan_r3_c3_test%00", "postgresql://u:p@localhost:5432/slideplan_r3_c3_test%2Fx", "postgresql://u:p@localhost:5432/slideplan_r3_c3_test%20", "postgresql://u:p@localhost:5432/%E0%A4%A", "postgresql://u:p@localhost:5432/slideplan_r3_c3_test;drop"])
      expect(checkDedicatedSlidePlanDbUrl(bad).ok, bad).toBe(false);
  });
  it("rejection reasons never echo the URL, user, password or database name", () => {
    for (const u of [url("ai_course_builder"), url("slideplan_r3_test"), url("slideplan_r3_c3_test", "db.internal"), "postgresql://u:SECRETPW@localhost,x:5432/slideplan_r3_c3_test", "postgresql://u:SECRETPW@localhost:5432/slideplan_r3_c3_test?host=evil"]) {
      const r = checkDedicatedSlidePlanDbUrl(u);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).not.toMatch(/SECRETPW|user:|ai_course_builder|slideplan_r3_test|db\.internal|evil/);
    }
  });
  it("opt-in: unset or blank is skipped (offline behavior preserved); a supplied unsafe URL FAILS VISIBLY with no connection and no URL echoed", () => {
    for (const v of [undefined, "", "   "]) expect(evaluateOptIn(v, checkDedicatedSlidePlanDbUrl)).toMatchObject({ enabled: false, rejected: false });
    for (const v of [url("ai_course_builder"), url("slideplan_r3_test"), url("slideplan_r3_c3_test", "example.com"), "garbage"]) {
      const o = evaluateOptIn(v, checkDedicatedSlidePlanDbUrl);
      expect(o).toMatchObject({ enabled: false, rejected: true, url: "", dbName: "" });
      expect(o.reason).not.toMatch(/SECRETPW/);
    }
  });
});
