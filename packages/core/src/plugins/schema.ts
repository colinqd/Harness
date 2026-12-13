import { z } from "zod";

/** The JSON Schema subset a plugin's `parameters` may use. Anything else is refused. */
const SCALAR_TYPES = ["string", "number", "integer", "boolean", "array"] as const;
type ScalarType = (typeof SCALAR_TYPES)[number];

const TOP_LEVEL_KEYS = new Set(["type", "properties", "required", "description", "additionalProperties", "title"]);
const PROPERTY_KEYS = new Set(["type", "description", "title", "items", "enum", "default"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns an error message, or undefined when the schema is inside the subset.
 * The subset is deliberately small: a plugin schema the harness cannot validate is
 * worse than no schema, because the model would trust parameters nobody checks.
 */
export function validateParametersSchema(schema: unknown, toolName: string): string | undefined {
  if (!isPlainObject(schema)) return `tool ${toolName}: parameters must be an object`;
  for (const key of Object.keys(schema)) {
    if (!TOP_LEVEL_KEYS.has(key)) return `tool ${toolName}: unsupported schema keyword ${key}`;
  }
  if (schema.type !== "object") return `tool ${toolName}: parameters.type must be "object"`;
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((item) => typeof item !== "string")) {
      return `tool ${toolName}: parameters.required must be an array of strings`;
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    return `tool ${toolName}: parameters.additionalProperties must be a boolean`;
  }
  const properties = schema.properties;
  if (properties === undefined) return undefined;
  if (!isPlainObject(properties)) return `tool ${toolName}: parameters.properties must be an object`;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  for (const [name, property] of Object.entries(properties)) {
    if (!isPlainObject(property)) return `tool ${toolName}: parameters.properties.${name} must be an object`;
    for (const key of Object.keys(property)) {
      if (!PROPERTY_KEYS.has(key)) {
        return `tool ${toolName}: parameters.properties.${name} uses unsupported keyword ${key}`;
      }
    }
    const type = property.type;
    if (typeof type !== "string" || !(SCALAR_TYPES as readonly string[]).includes(type)) {
      return `tool ${toolName}: parameters.properties.${name}.type must be one of ${SCALAR_TYPES.join(", ")}`;
    }
    if (type === "array") {
      const items = property.items;
      if (!isPlainObject(items) || typeof items.type !== "string") {
        return `tool ${toolName}: parameters.properties.${name}.items needs a type`;
      }
      if (!["string", "number", "integer", "boolean"].includes(items.type)) {
        return `tool ${toolName}: parameters.properties.${name}.items.type must be a scalar`;
      }
    }
    if (property.enum !== undefined) {
      if (!Array.isArray(property.enum) || property.enum.length === 0) {
        return `tool ${toolName}: parameters.properties.${name}.enum must be a non-empty array`;
      }
    }
    if (required.has(name) && property.default !== undefined) {
      return `tool ${toolName}: parameters.properties.${name} is required and cannot have a default`;
    }
  }
  for (const name of required) {
    if (!(name in properties)) return `tool ${toolName}: parameters.required lists unknown property ${name}`;
  }
  return undefined;
}

function scalar(property: Record<string, unknown>): z.ZodTypeAny {
  const type = property.type as ScalarType;
  const enumValues = property.enum as unknown[] | undefined;
  switch (type) {
    case "string":
      return enumValues ? z.enum(enumValues.map((item) => String(item)) as [string, ...string[]]) : z.string();
    case "number":
      return z.number();
    case "integer":
      return z.number().int();
    case "boolean":
      return z.boolean();
    case "array": {
      const items = property.items as Record<string, unknown>;
      const inner = scalar({ type: items.type as string });
      return z.array(inner);
    }
    default:
      return z.unknown();
  }
}

/** Turns the validated subset into a zod schema, so the registry checks arguments once. */
export function toZodSchema(schema: unknown): z.ZodType<Record<string, unknown>> {
  const record = schema as {
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
  };
  const shape: Record<string, z.ZodTypeAny> = {};
  const required = new Set(record.required ?? []);
  for (const [name, property] of Object.entries(record.properties ?? {})) {
    const base = scalar(property);
    shape[name] = required.has(name) ? base : base.optional();
  }
  const object = z.object(shape);
  const built = record.additionalProperties === true ? object.passthrough() : object.strict();
  return built as unknown as z.ZodType<Record<string, unknown>>;
}
