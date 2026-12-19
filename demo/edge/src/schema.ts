// JSON Schema subset validator for tool arguments. It covers every keyword the generated tool schemas use;
// test/schema.test.ts fails if bundle.json starts using a keyword this file does not know.

type Schema = Record<string, unknown>;

export const SUPPORTED_KEYWORDS = new Set([
  "type", "enum", "const", "properties", "required", "additionalProperties", "items",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "pattern",
  "minItems", "maxItems", "anyOf", "oneOf", "allOf",
  // annotations (no validation effect)
  "description", "title", "default", "examples", "format", "deprecated", "readOnly", "writeOnly",
]);

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(want: string, v: unknown): boolean {
  const t = typeOf(v);
  return want === t || (want === "number" && t === "integer");
}

const patternCache = new Map<string, RegExp>();

export function validate(schema: Schema, value: unknown, path = "(arguments)", errors: string[] = []): string[] {
  if (errors.length >= 5) return errors;
  const err = (m: string) => errors.push(`${path}: ${m}`);
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  if (types && !types.some((t) => typeMatches(t, value))) {
    err(`${JSON.stringify(value)?.slice(0, 60)} is not of type ${types.map((t) => `'${t}'`).join(", ")}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    err(`${JSON.stringify(value)?.slice(0, 60)} is not one of ${JSON.stringify(schema.enum).slice(0, 200)}`);
  }
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) err(`must be ${JSON.stringify(schema.const)}`);
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) err(`${value} is less than the minimum of ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) err(`${value} is greater than the maximum of ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) err(`${value} must be > ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) err(`${value} must be < ${schema.exclusiveMaximum}`);
  }
  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof schema.minLength === "number" && len < schema.minLength) err(`'${value.slice(0, 40)}' is too short`);
    if (typeof schema.maxLength === "number" && len > schema.maxLength) err(`'${value.slice(0, 40)}…' is too long`);
    if (typeof schema.pattern === "string") {
      let re = patternCache.get(schema.pattern);
      if (!re) patternCache.set(schema.pattern, (re = new RegExp(schema.pattern, "u")));
      if (!re.test(value)) err(`'${value.slice(0, 40)}' does not match '${schema.pattern}'`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) err("has too few items");
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) err("has too many items");
    if (schema.items && typeof schema.items === "object") value.forEach((v, i) => validate(schema.items as Schema, v, `${path === "(arguments)" ? "" : path + "/"}${i}`, errors));
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const r of (schema.required ?? []) as string[]) if (!(r in obj)) err(`'${r}' is a required property`);
    for (const [k, v] of Object.entries(obj)) {
      const sub = `${path === "(arguments)" ? "" : path + "/"}${k}`;
      if (k in props) validate(props[k]!, v, sub, errors);
      else if (schema.additionalProperties === false) err(`additional property '${k}' is not allowed`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") validate(schema.additionalProperties as Schema, v, sub, errors);
    }
  }
  for (const s of (schema.allOf ?? []) as Schema[]) validate(s, value, path, errors);
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s) => validate(s as Schema, value, path, []).length === 0)) err("does not match any allowed schema");
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((s) => validate(s as Schema, value, path, []).length === 0).length !== 1) err("must match exactly one schema");
  return errors;
}
