import { describe, expect, test } from "bun:test";
import { canonicalJson, sha256 } from "./canonical.ts";

describe("canonical serialization", () => {
  test("sorts object keys and produces stable hashes", () => {
    const first = canonicalJson({ z: 1, nested: { b: 2, a: 1 } });
    const second = canonicalJson({ nested: { a: 1, b: 2 }, z: 1 });
    expect(first).toBe(second);
    expect(sha256(first)).toBe(sha256(second));
  });

  test("rejects values that JSON.stringify would silently alter", () => {
    expect(() => canonicalJson({ value: Number.NaN })).toThrow();
    expect(() => canonicalJson({ value: undefined })).toThrow();
    expect(() => canonicalJson({ value: 1n })).toThrow();
  });
});
