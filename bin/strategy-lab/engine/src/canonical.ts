function normalize(value: unknown, path: string, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} must not contain NaN or infinity.`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError(`${path} contains a circular reference.`);
    seen.add(value);
    const result = Array.from(value, (item, index) => normalize(item, `${path}[${index}]`, seen));
    seen.delete(value);
    return result;
  }
  if (typeof value === "object") {
    if (seen.has(value)) throw new TypeError(`${path} contains a circular reference.`);
    seen.add(value);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain plain JSON objects.`);
    }
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) {
        throw new TypeError(`${path}.${key} must not be undefined.`);
      }
      normalized[key] = normalize(record[key], `${path}.${key}`, seen);
    }
    seen.delete(value);
    return normalized;
  }
  throw new TypeError(`${path} contains a non-JSON value.`);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value, "value"));
}

export function sha256(value: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}
