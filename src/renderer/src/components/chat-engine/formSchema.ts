/** One question of an MCP elicitation, read from its JSON Schema. */
export type FormField = {
  name: string;
  label: string;
  description?: string;
  required: boolean;
} & (
  | { kind: "text"; format?: "email" | "uri" | "date" | "date-time"; initial: string; minLength?: number; maxLength?: number; pattern?: string }
  | { kind: "number"; integer: boolean; initial: string; minimum?: number; maximum?: number }
  | { kind: "boolean"; initial: boolean }
  | { kind: "choice"; options: { value: string; label: string }[]; initial: string }
  | { kind: "choices"; options: { value: string; label: string }[]; initial: string[]; minItems?: number; maxItems?: number }
  /** A shape MCP does not define for forms. The user can still answer it as JSON. */
  | { kind: "json"; initial: string }
);

export type FormValues = Record<string, string | boolean | string[]>;

type Schema = Record<string, unknown>;

const isSchema = (value: unknown): value is Schema => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function choices(schema: Schema): { value: string; label: string }[] | null {
  const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null;
  if (titled?.length && titled.every(option => isSchema(option) && typeof option.const === "string")) {
    return (titled as Schema[]).map(option => ({ value: option.const as string, label: text(option.title) ?? option.const as string }));
  }
  if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.every(option => typeof option === "string")) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    return (schema.enum as string[]).map((value, index) => ({ value, label: text(names[index]) ?? value }));
  }
  return null;
}

function field(name: string, schema: Schema, required: boolean): FormField {
  const base = { name, label: text(schema.title) || name, description: text(schema.description), required };
  const options = choices(schema);
  if (options) return { ...base, kind: "choice", options, initial: text(schema.default) ?? "" };
  switch (schema.type) {
    case "boolean":
      return { ...base, kind: "boolean", initial: schema.default === true };
    case "number":
    case "integer":
      return {
        ...base, kind: "number", integer: schema.type === "integer",
        initial: number(schema.default)?.toString() ?? "", minimum: number(schema.minimum), maximum: number(schema.maximum),
      };
    case "string": {
      const format = text(schema.format);
      return {
        ...base, kind: "text", initial: text(schema.default) ?? "",
        format: format === "email" || format === "uri" || format === "date" || format === "date-time" ? format : undefined,
        minLength: number(schema.minLength), maxLength: number(schema.maxLength), pattern: text(schema.pattern),
      };
    }
    case "array": {
      const items = isSchema(schema.items) ? choices(schema.items) : null;
      if (items) return {
        ...base, kind: "choices", options: items, minItems: number(schema.minItems), maxItems: number(schema.maxItems),
        initial: Array.isArray(schema.default) ? schema.default.filter(value => typeof value === "string") : [],
      };
    }
  }
  return { ...base, kind: "json", initial: schema.default === undefined ? "" : JSON.stringify(schema.default, null, 2) };
}

/** An empty list means the server only asks for consent. */
export function formFields(schema: unknown): FormField[] {
  if (!isSchema(schema) || !isSchema(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(schema.properties).map(([name, value]) => field(name, isSchema(value) ? value : {}, required.has(name)));
}

export function initialValues(fields: FormField[]): FormValues {
  return Object.fromEntries(fields.map(item => [item.name, item.initial]));
}

function problem(item: FormField, value: FormValues[string]): string | null {
  const empty = value === "" || (Array.isArray(value) && !value.length);
  if (item.kind === "boolean") return null;
  if (empty) return item.required ? "This is needed." : null;
  switch (item.kind) {
    case "text": {
      const input = value as string;
      if (item.minLength !== undefined && input.length < item.minLength) return `Use at least ${item.minLength} characters.`;
      if (item.maxLength !== undefined && input.length > item.maxLength) return `Use at most ${item.maxLength} characters.`;
      if (item.format === "email" && !/^[^\s@]+@[^\s@]+$/.test(input)) return "Enter an email address.";
      if (item.format === "uri" && !URL.canParse(input)) return "Enter a full address, such as https://example.com.";
      if (item.pattern) {
        try {
          if (!new RegExp(item.pattern, "u").test(input)) return "This does not match the format the server asks for.";
        } catch {
          // The server checks its own pattern if this one cannot run here.
        }
      }
      return null;
    }
    case "number": {
      const input = Number(value);
      if (!Number.isFinite(input)) return "Enter a number.";
      if (item.integer && !Number.isInteger(input)) return "Enter a whole number.";
      if (item.minimum !== undefined && input < item.minimum) return `Enter ${item.minimum} or more.`;
      if (item.maximum !== undefined && input > item.maximum) return `Enter ${item.maximum} or less.`;
      return null;
    }
    case "choices":
      if (item.minItems !== undefined && (value as string[]).length < item.minItems) return `Choose at least ${item.minItems}.`;
      if (item.maxItems !== undefined && (value as string[]).length > item.maxItems) return `Choose at most ${item.maxItems}.`;
      return null;
    case "json":
      try {
        JSON.parse(value as string);
        return null;
      } catch {
        return "Enter valid JSON.";
      }
    default:
      return null;
  }
}

export function readForm(fields: FormField[], values: FormValues): { errors: Record<string, string>; content: Record<string, unknown> } {
  const errors: Record<string, string> = {};
  const content: Record<string, unknown> = {};
  for (const item of fields) {
    const value = values[item.name];
    const wrong = problem(item, value);
    if (wrong) {
      errors[item.name] = wrong;
      continue;
    }
    if (item.kind === "boolean") content[item.name] = value === true;
    else if (value === "" || (Array.isArray(value) && !value.length && !item.required)) continue;
    else if (item.kind === "number") content[item.name] = Number(value);
    else if (item.kind === "json") content[item.name] = JSON.parse(value as string);
    else if (item.kind === "text" && item.format === "date-time" && Number.isFinite(Date.parse(value as string))) {
      // The picker gives local time without a zone, which JSON Schema refuses.
      content[item.name] = new Date(value as string).toISOString();
    } else content[item.name] = value;
  }
  return { errors, content };
}
