import { nativeTypes, type Emitter } from "./native";
import { pascal, type Contract } from "./schema";

const camel = (s: string) => s[0].toLowerCase() + s.slice(1);
const swift: Emitter = {
  primitive: {
    integer: "Int",
    number: "Double",
    string: "String",
    boolean: "Bool",
    json: "ThyraProtocol.Value",
  },
  optional: (t) => (t.endsWith("?") ? t : t + "?"),
  list: (t) => `[${t}]`,
  map: (t) => `[String: ${t}]`,
  strings: (
    name,
    values,
  ) => `public struct ${name}: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
${values.map((v) => `    public static let \`${camel(pascal(v))}\` = Self(rawValue: "${v}")`).join("\n")}
}`,
  object(name, fields) {
    const props = fields.map((f) => `    public let \`${f.key}\`: ${f.type}`);
    const params = fields.map(
      (f) => `\`${f.key}\`: ${f.type}${f.optional ? " = nil" : ""}`,
    );
    const init = fields.map((f) => `        self.\`${f.key}\` = \`${f.key}\``);
    const lines = [
      `public struct ${name}: Codable, Sendable {`,
      ...props,
      `    public init(${params.join(", ")}) {`,
      ...init,
      "    }",
    ];
    // Swift's synthesized encoder omits nil. Required nullable wire fields
    // (e.g. pane.rename.label) must send an explicit JSON null.
    if (fields.some((f) => !f.optional && f.nullable)) {
      lines.push(
        "    public func encode(to encoder: any Encoder) throws {",
        "        var values = encoder.container(keyedBy: CodingKeys.self)",
        ...fields.map(
          (f) =>
            `        try values.encode${f.optional ? "IfPresent" : ""}(self.\`${f.key}\`, forKey: .\`${f.key}\`)`,
        ),
        "    }",
      );
    }
    return [...lines, "}"].join("\n");
  },
  tuple(name, types) {
    const fields = types.map((t, i) => `    public let item${i}: ${t}`);
    return [
      `public struct ${name}: Codable, Sendable {`,
      ...fields,
      `    public init(${types.map((t, i) => `_ item${i}: ${t}`).join(", ")}) {`,
      ...types.map((_, i) => `        self.item${i} = item${i}`),
      "    }",
      "    public init(from decoder: any Decoder) throws {",
      "        var values = try decoder.unkeyedContainer()",
      ...types.map((t, i) => `        item${i} = try values.decode(${t}.self)`),
      '        guard values.isAtEnd else { throw DecodingError.dataCorruptedError(in: values, debugDescription: "Extra tuple element") }',
      "    }",
      "    public func encode(to encoder: any Encoder) throws {",
      "        var values = encoder.unkeyedContainer()",
      ...types.map((_, i) => `        try values.encode(item${i})`),
      "    }",
      "}",
    ].join("\n");
  },
  union(name, types, tags) {
    return [
      `public enum ${name}: Codable, Sendable {`,
      ...types.map((t) => `    case ${camel(t)}(${t})`),
      "    public init(from decoder: any Decoder) throws {",
      "        let value = try decoder.singleValueContainer()",
      ...types.map(
        (t, i) =>
          `        if let decoded = try? value.decode(${t}.self)${tags[i] === undefined ? "" : `, decoded.type == ${JSON.stringify(tags[i])}`} { self = .${camel(t)}(decoded); return }`,
      ),
      `        throw DecodingError.dataCorruptedError(in: value, debugDescription: "Unrecognized ${name}")`,
      "    }",
      "    public func encode(to encoder: any Encoder) throws {",
      "        var value = encoder.singleValueContainer()",
      "        switch self {",
      ...types.map(
        (t) => `        case .${camel(t)}(let item): try value.encode(item)`,
      ),
      "        }",
      "    }",
      "}",
    ].join("\n");
  },
};

export function swiftSource(doc: Contract) {
  const methods = swift.strings(
    "Method",
    doc.methods.map((m) => m.name),
  );
  const body = [methods, nativeTypes(doc.components.schemas, swift)].join(
    "\n\n",
  );
  return (
    "import Foundation\n\npublic enum ThyraRPC {\n" +
    body
      .split("\n")
      .map((s) => (s ? "    " + s : ""))
      .join("\n") +
    "\n}\n"
  );
}
