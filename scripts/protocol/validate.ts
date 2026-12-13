import Ajv from "ajv";
import document from "../../protocol/thyra.openrpc.json";

// Compile on demand. The document itself is the resolution root for every
// #/components/schemas reference, including the ones in method descriptors.
const validator = new Ajv({ strict: false, allErrors: true });
validator.addSchema(document, "urn:thyra:ws");
export function componentValidator(
  name: keyof typeof document.components.schemas,
) {
  const validate = validator.getSchema(
    "urn:thyra:ws#/components/schemas/" + name,
  );
  if (!validate) throw new Error("Missing protocol component: " + name);
  return validate;
}
