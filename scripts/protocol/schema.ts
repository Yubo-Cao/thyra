import { createGenerator } from "ts-json-schema-generator";

// Subset emitted by ts-json-schema-generator for the wire model. Unsupported
// type constructs are rejected by the native emitters during generation.
export interface Schema {
  $ref?: string;
  type?: string | string[];
  const?: string | boolean;
  enum?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: Schema | boolean;
  required?: string[];
  items?: Schema | Schema[];
  anyOf?: Schema[];
  not?: Schema;
  description?: string;
  throws?: string;
}
export const pascal = (wire: string) =>
  wire
    .split(/[._-]/)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");
export const reference = (name: string) => ({
  $ref: "#/components/schemas/" + name,
});
export const refName = (schema: Schema) => schema.$ref?.split("/").at(-1);

export function contract() {
  const generated = createGenerator({
    // Pin input order independently of filesystem glob order. Within each
    // file, declaration order determines fields and native initializer labels.
    tsconfig: "scripts/protocol/tsconfig.json",
    type: "*",
    expose: "export",
    additionalProperties: true,
    jsDoc: "extended",
    extraTags: ["not", "throws"],
    skipTypeCheck: true,
  }).createSchema("*");
  const schemas: Record<string, Schema> = JSON.parse(
    JSON.stringify(generated.definitions, (key, value) =>
      key === "$ref"
        ? value.replace("#/definitions/", "#/components/schemas/")
        : value,
    ),
  );
  const events = Object.entries(schemas.Events.properties!).map(
    ([event, data]) => {
      // The legacy collaboration_updated spelling carries the same payload.
      const name = pascal(event) + "Event";
      if (
        schemas[name] &&
        JSON.stringify(schemas[name]) !== JSON.stringify(data)
      )
        throw new Error("Conflicting event component: " + name);
      schemas[name] = data;
      return { event, data: reference(name) };
    },
  );
  delete schemas.Events;
  const entries = Object.entries(schemas.Methods.properties!);
  delete schemas.Methods;
  const methods = entries.map(([name, method]) => {
    const { params, result } = method.properties!;
    const paramsName = pascal(name) + "Params";
    const resultName = pascal(name) + "Result";
    schemas[paramsName] = params;
    schemas[resultName] = result;
    const shape = schemas[refName(params) ?? paramsName];
    const descriptors = Object.entries(shape.properties ?? {}).map(
      ([name, schema]) => ({
        name,
        schema,
        required: shape.required?.includes(name) ?? false,
      }),
    );
    const global = /^(bridge|connections)\./.test(name);
    return {
      name,
      description: method.description,
      paramStructure: "by-name",
      params: descriptors.sort(
        (a, b) => Number(b.required) - Number(a.required),
      ),
      result: { name: "result", schema: reference(resultName) },
      "x-params": reference(paramsName),
      "x-error": {
        schema: reference("RpcError"),
        description: [
          "An invalid envelope or denied operation returns an error.",
          ...(global
            ? []
            : [
                "An unknown, unavailable or replaced connection fails the call.",
              ]),
          ...(method.throws ? [method.throws] : []),
        ].join(" "),
      },
      "x-scope": global ? "bridge" : "connection",
    };
  });
  return {
    openrpc: "1.3.2",
    info: {
      title: "Thyra WebSocket protocol",
      version: "2",
      description:
        "OpenRPC method descriptors for /ws. Thyra uses string request IDs, named parameters and message-only errors. The first server message is BridgeHello.",
    },
    "x-events": events,
    "x-hello": reference("BridgeHello"),
    "x-push": reference("ServerPush"),
    "x-request": reference("RpcRequest"),
    "x-notification": reference("FrameAckNotification"),
    "x-success": reference("RpcSuccess"),
    "x-failure": reference("RpcFailure"),
    methods,
    components: { schemas },
  };
}
export type Contract = ReturnType<typeof contract>;
