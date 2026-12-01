import { msg } from "./i18n";
// Adapted from coretrace-web/components/app/tool-config/options.ts.
// Pure helpers for the per-tool option editor: fields from a tool's JSON Schema and presentation
// hints, which fields apply, validation of what the person touched, and the version 2 config the
// platform accepts. No React in here, so the Desktop app can share it.

export type OptionValue = boolean | number | string | string[];

/** Options a person touched for one tool. An absent name inherits the tool's default. */
export type ToolOptions = Record<string, OptionValue>;

/** Touched options for every tool, keyed by tool id. */
export type ConfigState = Record<string, ToolOptions>;

export type OptionKind =
  | "boolean"
  | "integer"
  | "number"
  | "string"
  | "enum"
  | "string-list"
  | "enum-list";

export interface Choice {
  value: string;
  label: string;
}

export interface OptionField {
  name: string;
  kind: OptionKind;
  label: string;
  description: string | undefined;
  group: string;
  order: number;
  unit: string | undefined;
  advanced: boolean;
  required: boolean;
  requiresEntitlement?: string;
  locked?: string;
  /** The tool's default, when its schema states one. */
  defaultValue: OptionValue | undefined;
  choices: Choice[];
  minimum: number | undefined;
  maximum: number | undefined;
  minItems: number | undefined;
  maxItems: number | undefined;
  visibleIf: Record<string, unknown>;
}

export type ConfigPayload = {
  config_version: 2;
  tools: Record<string, ToolOptions>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;

const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** "max_time" becomes "Max time": the label when the registry publishes none. */
export function humanise(name: string): string {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function itemsOf(property: Record<string, unknown>): Record<string, unknown> {
  return isRecord(property.items) ? property.items : {};
}

function kindOf(property: Record<string, unknown>): OptionKind | undefined {
  switch (property.type) {
    case "boolean":
      return "boolean";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "string":
      return strings(property.enum) ? "enum" : "string";
    case "array": {
      const items = itemsOf(property);
      if (items.type !== "string") return undefined;
      return strings(items.enum) ? "enum-list" : "string-list";
    }
    default:
      return undefined;
  }
}

function defaultOf(kind: OptionKind, value: unknown): OptionValue | undefined {
  switch (kind) {
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "integer":
    case "number":
      return number(value);
    case "string":
    case "enum":
      return text(value);
    case "string-list":
    case "enum-list":
      return strings(value);
  }
}

/**
 * The fields a tool's schema describes, in the order the registry gives them (`order`, then the
 * schema's own order). Options whose type the editor does not draw are left out and stay on the
 * tool's default. `ui` is the catalogue's config_ui; when it is absent every field is General.
 */
export function schemaFields(schema: unknown, ui?: unknown): OptionField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const hints = isRecord(ui) ? ui : {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required : [],
  );
  const fields = Object.entries(schema.properties).flatMap(
    ([name, raw]): OptionField[] => {
      if (!isRecord(raw)) return [];
      const kind = kindOf(raw);
      if (!kind) return [];
      const given = hints[name];
      const hint: Record<string, unknown> = isRecord(given) ? given : {};
      const enumLabels: Record<string, unknown> = isRecord(hint.enum_labels)
        ? hint.enum_labels
        : {};
      const values =
        kind === "enum" ? strings(raw.enum) : strings(itemsOf(raw).enum);
      return [
        {
          name,
          kind,
          label: text(hint.label) ?? humanise(name),
          description: text(hint.description) ?? text(raw.description),
          group: text(hint.group) ?? msg("Général"),
          order: number(hint.order) ?? Number.MAX_SAFE_INTEGER,
          unit: text(hint.unit),
          advanced: hint.advanced === true,
          required: required.has(name),
          requiresEntitlement: text(hint.requires_entitlement),
          defaultValue: defaultOf(kind, raw.default),
          choices: (values ?? []).map((value) => ({
            value,
            label: text(enumLabels[value]) ?? value,
          })),
          minimum: number(raw.minimum),
          maximum: number(raw.maximum),
          minItems: number(raw.minItems),
          maxItems: number(raw.maxItems) ?? number(itemsOf(raw).maxItems),
          visibleIf: isRecord(hint.visible_if) ? hint.visible_if : {},
        },
      ];
    },
  );
  // Array.sort is stable, so equal orders keep the schema's own sequence.
  return fields.sort((a, b) => a.order - b.order);
}

/** The fields that apply right now: a visible_if condition compares the effective value. */
export function visibleFields(
  fields: OptionField[],
  options: ToolOptions,
): OptionField[] {
  const byName = new Map(fields.map((field) => [field.name, field]));
  const effective = (name: string) =>
    options[name] ?? byName.get(name)?.defaultValue;
  return fields.filter((field) =>
    Object.entries(field.visibleIf).every(
      ([name, expected]) =>
        JSON.stringify(effective(name)) === JSON.stringify(expected),
    ),
  );
}

/** The options a person has changed on fields that apply. Hidden fields' values are dropped. */
export function changedOptions(
  fields: OptionField[],
  options: ToolOptions,
): Array<{ field: OptionField; value: OptionValue }> {
  return visibleFields(fields, options).flatMap((field) => {
    const value = options[field.name];
    return value === undefined || field.locked ? [] : [{ field, value }];
  });
}

function checkBounds(field: OptionField, value: number): string | undefined {
  if (field.minimum !== undefined && value < field.minimum) {
    return msg("La valeur doit être au moins {0}.", field.minimum);
  }
  if (field.maximum !== undefined && value > field.maximum) {
    return msg("La valeur doit être au plus {0}.", field.maximum);
  }
  return undefined;
}

// `required` only demands the property is present, so an empty list is refused only by minItems.
function checkItems(field: OptionField, items: string[]): string | undefined {
  if (field.minItems !== undefined && items.length < field.minItems) {
    return msg("Choisissez au moins {0} éléments.", field.minItems);
  }
  if (field.maxItems !== undefined && items.length > field.maxItems) {
    return msg("Choisissez au plus {0} éléments.", field.maxItems);
  }
  return undefined;
}

function checkOption(
  field: OptionField,
  value: OptionValue | undefined,
): string | undefined {
  if (value === undefined) {
    return field.required && field.defaultValue === undefined
      ? msg("Ce paramètre est obligatoire.")
      : undefined;
  }
  switch (field.kind) {
    case "boolean":
      return typeof value === "boolean"
        ? undefined
        : msg("Choisissez oui ou non.");
    case "integer":
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value))
        return msg("Saisissez un nombre.");
      if (field.kind === "integer" && !Number.isInteger(value))
        return msg("Saisissez un nombre entier.");
      return checkBounds(field, value);
    case "string":
      if (typeof value !== "string") return msg("Saisissez du texte.");
      return field.required && value.trim() === ""
        ? msg("Ce paramètre est obligatoire.")
        : undefined;
    case "enum":
      return typeof value === "string" &&
        field.choices.some((c) => c.value === value)
        ? undefined
        : msg("Choisissez une valeur de la liste.");
    case "string-list": {
      const items = strings(value);
      return items
        ? checkItems(field, items)
        : msg("Saisissez une liste de valeurs.");
    }
    case "enum-list": {
      const items = strings(value);
      if (
        !items?.every((item) => field.choices.some((c) => c.value === item))
      ) {
        return msg("Choisissez des valeurs dans la liste.");
      }
      return checkItems(field, items);
    }
  }
}

/** Messages keyed by option name, for the touched options that apply and are invalid. */
export function validateOptions(
  fields: OptionField[],
  options: ToolOptions,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of visibleFields(fields, options)) {
    const message = field.locked
      ? undefined
      : checkOption(field, options[field.name]);
    if (message) errors[field.name] = message;
  }
  return errors;
}

/**
 * The config to send. Only tools selected for this request, only options touched on fields that
 * apply. Nothing touched means no config at all, so the request is the legacy one.
 */
export function buildConfigPayload(
  selected: Array<{ id: string; fields: OptionField[] }>,
  state: ConfigState,
): ConfigPayload | undefined {
  const tools: Record<string, ToolOptions> = {};
  for (const { id, fields } of selected) {
    const sent = Object.fromEntries(
      changedOptions(fields, state[id] ?? {}).map(({ field, value }) => [
        field.name,
        value,
      ]),
    );
    if (Object.keys(sent).length > 0) tools[id] = sent;
  }
  return Object.keys(tools).length > 0
    ? { config_version: 2, tools }
    : undefined;
}

/** What a value reads as to a person: "yes", "10 s", the enum label, or a comma list. */
export function formatOptionValue(
  field: OptionField,
  value: OptionValue,
): string {
  if (typeof value === "boolean") return value ? msg("Oui") : msg("Non");
  if (typeof value === "number")
    return field.unit ? `${value} ${field.unit}` : String(value);
  if (typeof value === "string") {
    return field.choices.find((c) => c.value === value)?.label ?? value;
  }
  if (value.length === 0) return msg("Aucune valeur");
  return value
    .map((item) => field.choices.find((c) => c.value === item)?.label ?? item)
    .join(", ");
}

/** Text in a number box to a value. Nothing typed leaves the option untouched. */
export function parseNumberInput(input: string): number | string | undefined {
  if (input.trim() === "") return undefined;
  const parsed = Number(input);
  // A non-number stays text, so validation can say why it is not sent.
  return Number.isFinite(parsed) ? parsed : input;
}

/** Lines or commas to a list. Nothing typed leaves the option untouched. */
export function parseListInput(input: string): string[] | undefined {
  const items = input
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}
