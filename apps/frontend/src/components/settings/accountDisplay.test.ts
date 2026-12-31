import { describe, expect, it } from "vitest";
import { initialsFor, localeDisplayName, timeZoneDisplayName } from "./accountDisplay";

describe("initialsFor", () => {
  it.each<[string | null, string, string]>([
    ["Ada Lovelace", "ada@example.com", "AL"],
    ["  Ada   Byron  Lovelace ", "ada@example.com", "AL"],
    ["ada", "ada@example.com", "A"],
    ["Émile Zola", "e@example.com", "ÉZ"],
    ["李 雷", "x@example.com", "李雷"],
    ["!!! ???", "zoe@example.com", "Z"],
    ["😀 Test", "t@example.com", "T"],
    ["😀 Grace Hopper", "t@example.com", "GH"],
    ["😀 Grace", "t@example.com", "G"],
    ["Grace 😀 Hopper", "t@example.com", "GH"],
    ["Grace - Hopper", "t@example.com", "GH"],
    ["Grace Brewster 🚀 Murray Hopper", "t@example.com", "GH"],
    ["Grace Hopper 😀", "t@example.com", "GH"],
    ["😀 🚀 ---", "grace@example.com", "G"],
    ["🙂", "zed@example.com", "Z"],
    ["😀 李 雷", "t@example.com", "李雷"],
    ["😀 Émile Zola", "t@example.com", "ÉZ"],
    [null, "grace@example.com", "G"],
    ["", "_under@example.com", "U"],
    [null, "!!!", "?"],
  ])("derives initials for name %j / email %j as %j", (name, email, expected) => {
    expect(initialsFor(name, email)).toBe(expected);
  });
});

describe("localeDisplayName", () => {
  it("names a valid locale in English", () => {
    expect(localeDisplayName("en")).toMatch(/English/);
  });

  it.each(["not a locale!!", "", "en_US_garbage_value"])("returns null for the invalid locale %j", (locale) => {
    expect(localeDisplayName(locale)).toBeNull();
  });
});

describe("timeZoneDisplayName", () => {
  it("names a valid IANA zone", () => {
    expect(timeZoneDisplayName("UTC")).toEqual(expect.any(String));
  });

  it.each(["Mars/Phobos", "", "not-a-zone"])("returns null for the invalid zone %j", (zone) => {
    expect(timeZoneDisplayName(zone)).toBeNull();
  });
});
