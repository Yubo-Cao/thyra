import { pascal, refName, type Schema } from "./schema";

export interface Field {
  key: string;
  type: string;
  optional: boolean;
  nullable: boolean;
}
export interface Emitter {
  primitive: Record<string, string>;
  list(type: string): string;
  map(type: string): string;
  optional(type: string): string;
  object(name: string, fields: Field[]): string;
  strings(name: string, values: string[]): string;
  tuple(name: string, types: string[]): string;
  union(name: string, types: string[], tags: (string | undefined)[]): string;
}

// Name inline records by their containing property. References to a named
// component always reuse its declaration, including across request/result types.
export function nativeTypes(schemas: Record<string, Schema>, emit: Emitter) {
  const declarations = new Map<string, string>();
  const deny = (s: Schema): never => {
    throw new Error("Unsupported protocol schema: " + JSON.stringify(s));
  };
  function resolve(s: Schema, name: string): string {
    const ref = refName(s);
    if (ref) return resolve(schemas[ref], ref);
    if (Array.isArray(s.type) || s.anyOf?.some((t) => t.type === "null")) {
      const types = s.anyOf ?? (s.type as string[]).map((type) => ({ type }));
      const nonNull = types.filter((t) => t.type !== "null");
      if (nonNull.length !== 1) return deny(s);
      return emit.optional(resolve(nonNull[0], name));
    }
    if (declarations.has(name)) return name;
    let body: string;
    if (s.anyOf) {
      body = emit.union(
        name,
        s.anyOf.map((v, i) => resolve(v, name + "Variant" + i)),
        // A "type" literal distinguishes otherwise overlapping records (e.g.
        // a pause accepts just a reason, while a mic close adds a channel).
        s.anyOf.map((v) => {
          const variant = schemas[refName(v) ?? ""] ?? v;
          const tag = variant.properties?.type?.const;
          return typeof tag === "string" ? tag : undefined;
        }),
      );
    } else if (s.enum) {
      body = emit.strings(name, s.enum);
      if (!body) return emit.primitive.string;
    } else if (s.type === "array") {
      if (!s.items) return deny(s);
      if (!Array.isArray(s.items))
        return emit.list(resolve(s.items, name + "Item"));
      body = emit.tuple(
        name,
        s.items.map((t, i) => resolve(t, name + "Item" + i)),
      );
    } else if (s.type === "object") {
      if (
        !s.properties &&
        typeof s.additionalProperties === "object" &&
        !s.additionalProperties.not
      )
        return emit.map(resolve(s.additionalProperties, name + "Value"));
      if (!s.properties && !s.additionalProperties)
        return emit.map(emit.primitive.json);
      const fields = Object.entries(s.properties ?? {}).map(([key, child]) => {
        const type = resolve(child, name + pascal(key));
        const optional = !s.required?.includes(key);
        return {
          key,
          type: optional ? emit.optional(type) : type,
          optional,
          nullable: type.endsWith("?"),
        };
      });
      body = emit.object(name, fields);
    } else {
      if (!s.type) return emit.primitive.json;
      return emit.primitive[s.type] ?? deny(s);
    }
    declarations.set(name, body);
    return name;
  }
  for (const [name, s] of Object.entries(schemas)) resolve(s, name);
  return [...declarations.values()].join("\n\n");
}
