import { nativeTypes, type Emitter } from "./native";
import { pascal, type Contract } from "./schema";

const cs: Emitter = {
  primitive: {
    integer: "long",
    number: "double",
    string: "string",
    boolean: "bool",
    json: "JsonElement",
  },
  optional: (t) => (t.endsWith("?") ? t : t + "?"),
  list: (t) => `IReadOnlyList<${t}>`,
  map: (t) => `IReadOnlyDictionary<string, ${t}>`,
  // String fields intentionally preserve new enum values sent by a newer bridge.
  strings: () => "",
  object(name, fields) {
    return [
      `public sealed record ${name}`,
      "{",
      ...fields.flatMap((f) => [
        `    [JsonPropertyName("${f.key}")]`,
        ...(f.optional
          ? [
              "    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]",
            ]
          : []),
        `    public ${f.optional ? "" : "required "}${f.type} ${pascal(f.key)} { get; init; }`,
        "",
      ]),
      "}",
    ]
      .join("\n")
      .replace("\n\n}", "\n}");
  },
  tuple(name, types) {
    const parameters = types.map((t, i) => `${t} Item${i}`);
    return `[JsonConverter(typeof(${name}Converter))]
public sealed record ${name}(${parameters.join(", ")});

internal sealed class ${name}Converter : JsonConverter<${name}>
{
    public override ${name} Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        var items = document.RootElement;
        if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() != ${types.length})
            throw new JsonException("Invalid ${name} tuple.");
        return new(${types.map((t, i) => `items[${i}].Deserialize<${t}>(options)!`).join(", ")});
    }

    public override void Write(Utf8JsonWriter writer, ${name} value, JsonSerializerOptions options)
    {
        writer.WriteStartArray();
${types.map((_, i) => `        JsonSerializer.Serialize(writer, value.Item${i}, options);`).join("\n")}
        writer.WriteEndArray();
    }
}`;
  },
  union(name, types, tags) {
    return `[JsonConverter(typeof(${name}Converter))]
public abstract record ${name}
{
${types.map((t) => `    public sealed record As${t}(${t} Value) : ${name};`).join("\n")}
}

internal sealed class ${name}Converter : JsonConverter<${name}>
{
    public override ${name} Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        var item = document.RootElement;
${types
  .map(
    (
      t,
      i,
    ) => `        try { var decoded = item.Deserialize<${t}>(options)!; ${tags[i] === undefined ? "" : `if (decoded.Type == ${JSON.stringify(tags[i])}) `}return new ${name}.As${t}(decoded); }
        catch (JsonException) { }`,
  )
  .join("\n")}
        throw new JsonException("Unrecognized ${name}.");
    }

    public override void Write(Utf8JsonWriter writer, ${name} value, JsonSerializerOptions options)
    {
        switch (value)
        {
${types.map((t) => `            case ${name}.As${t} entry: JsonSerializer.Serialize(writer, entry.Value, options); break;`).join("\n")}
            default: throw new JsonException("Unrecognized ${name}.");
        }
    }
}`;
  },
};
function constants(name: string, values: string[]) {
  const members = values.map(
    (value) => `    public const string ${pascal(value)} = "${value}";`,
  );
  return `public static class ${name}\n{\n${members.join("\n")}\n}`;
}
export function csharpSource(doc: Contract) {
  return `#nullable enable
using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Thyra.Core.Protocol.Generated;

${constants(
  "RpcMethod",
  doc.methods.map((m) => m.name),
)}

${constants("Capability", Object.keys(doc.components.schemas.BridgeCapabilities.properties!))}

${constants("StreamEncoding", doc.components.schemas.StreamEncoding.enum!)}

${nativeTypes(doc.components.schemas, cs)}
`;
}
