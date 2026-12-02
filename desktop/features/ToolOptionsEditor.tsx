import { msg } from "../i18n";
import { useEffect, useId, useRef, useState } from "react";
import { Check } from "lucide-react";
import {
  buildConfigPayload,
  formatOptionValue,
  parseListInput,
  parseNumberInput,
  validateOptions,
  visibleFields,
  type ConfigState,
  type OptionField,
  type OptionValue,
  type ToolOptions,
} from "../toolOptions";
import type { QuotedTool } from "../types";

export type ConfigurableTool = {
  id: string;
  version: string;
  fields: OptionField[];
};

export function hasOptionErrors(
  tools: readonly ConfigurableTool[],
  state: ConfigState,
) {
  return tools.some(
    ({ id, fields }) =>
      Object.keys(validateOptions(fields, state[id] ?? {})).length > 0,
  );
}

export function ToolOptionsEditor({
  tools,
  state,
  change,
  portable,
  disabled,
}: {
  tools: ConfigurableTool[];
  state: ConfigState;
  change: (state: ConfigState) => void;
  portable?: boolean;
  disabled?: boolean;
}) {
  const [expert, setExpert] = useState(false);
  const [exchange, setExchange] = useState("");
  const [exchangeError, setExchangeError] = useState("");
  if (!tools.length) return null;
  const importConfig = () => {
    try {
      if (exchange.length > 64 * 1024)
        throw new Error(msg("Le document dépasse 64 Kio."));
      const next = importOptions(exchange, tools);
      change(next);
      setExchangeError("");
    } catch (e) {
      setExchangeError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <fieldset className="tool-picker tool-options-editor" disabled={disabled}>
      <legend>{msg("Paramètres des outils")}</legend>
      <p className="muted small">
        {msg("Les paramètres hérités conservent leurs valeurs par défaut.")}
      </p>
      <div className="tool-options-mode">
        <button
          type="button"
          aria-pressed={!expert}
          onClick={() => setExpert(false)}
        >
          <Check size={16} aria-hidden="true" />
          {msg("Guidé")}
        </button>
        <button
          type="button"
          aria-pressed={expert}
          onClick={() => setExpert(true)}
        >
          <Check size={16} aria-hidden="true" />
          {msg("Expert")}
        </button>
      </div>
      {tools.map(({ id, version, fields }) => {
        const options = state[id] ?? {};
        const errors = validateOptions(fields, options);
        const shown = visibleFields(fields, options).filter(
          (field) => expert || !field.advanced || !!errors[field.name],
        );
        const groups = Array.from(new Set(shown.map((field) => field.group)));
        return (
          <details
            key={id}
            open={Object.keys(errors).length ? true : undefined}
          >
            <summary>
              {id} · {version}
            </summary>
            {!shown.length && (
              <p className="muted small">
                {msg("Passez en mode expert pour voir les paramètres avancés.")}
              </p>
            )}
            {groups.map((group) => (
              <fieldset key={group} className="tool-options-group">
                <legend>{group}</legend>
                {shown
                  .filter((field) => field.group === group)
                  .map((field) =>
                    field.locked ? (
                      <p className="muted small" key={field.name}>
                        {field.label} · {field.locked}
                      </p>
                    ) : (
                      <OptionControl
                        key={field.name}
                        field={field}
                        value={options[field.name]}
                        error={errors[field.name]}
                        change={(value) => {
                          const next: ToolOptions = { ...options };
                          if (value === undefined) delete next[field.name];
                          else next[field.name] = value;
                          change({ ...state, [id]: next });
                        }}
                      />
                    ),
                  )}
              </fieldset>
            ))}
          </details>
        );
      })}
      {portable && expert && (
        <details>
          <summary>
            {msg("Importer ou exporter la configuration cloud")}
          </summary>
          <label>
            {msg("Configuration JSON")}
            <textarea
              value={exchange}
              onChange={(e) => setExchange(e.target.value)}
            />
          </label>
          <div className="inline">
            <button type="button" onClick={importConfig}>
              {msg("Importer")}
            </button>
            <button
              type="button"
              disabled={hasOptionErrors(tools, state)}
              onClick={() => {
                setExchange(
                  JSON.stringify(
                    buildConfigPayload(tools, state) ?? {
                      config_version: 2,
                      tools: {},
                    },
                    null,
                    2,
                  ),
                );
                setExchangeError("");
              }}
            >
              {msg("Exporter")}
            </button>
          </div>
          {exchangeError && (
            <p role="alert" className="error">
              {exchangeError}
            </p>
          )}
        </details>
      )}
    </fieldset>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function importOptions(
  text: string,
  tools: ConfigurableTool[],
): ConfigState {
  const parsed: unknown = JSON.parse(text);
  if (
    !isRecord(parsed) ||
    parsed.config_version !== 2 ||
    !isRecord(parsed.tools) ||
    Object.keys(parsed).some((k) => k !== "config_version" && k !== "tools")
  ) {
    throw new Error(
      msg("La configuration cloud doit utiliser le format version 2."),
    );
  }
  const entries = Object.entries(parsed.tools).map(([id, options]) => {
    const tool = tools.find((tool) => tool.id === id);
    if (!tool || !isRecord(options))
      throw new Error(msg("Outil indisponible ou non sélectionné : {0}.", id));
    const used = options as ToolOptions;
    const visible = new Set(
      visibleFields(tool.fields, used)
        .filter((field) => !field.locked)
        .map((field) => field.name),
    );
    for (const name of Object.keys(used)) {
      if (!visible.has(name))
        throw new Error(msg("Paramètre indisponible : {0} / {1}.", id, name));
    }
    const [error] = Object.entries(validateOptions(tool.fields, used));
    if (error) throw new Error(`${id} / ${error[0]} : ${error[1]}`);
    return [id, used];
  });
  return Object.fromEntries(entries);
}

function OptionControl({
  field,
  value,
  error,
  change,
}: {
  field: OptionField;
  value?: OptionValue;
  error?: string;
  change: (value: OptionValue | undefined) => void;
}) {
  const id = useId();
  const editing = useRef(false);
  const [listInput, setListInput] = useState("");
  useEffect(() => {
    if (!editing.current)
      setListInput(Array.isArray(value) ? value.join(", ") : "");
  }, [value]);
  const attrs = {
    id,
    "aria-invalid": !!error,
    "aria-describedby": `${id}-details`,
  };
  const inherit =
    field.defaultValue === undefined
      ? msg("Valeur de l’outil")
      : msg("Par défaut : {0}", formatOptionValue(field, field.defaultValue));
  const unit =
    field.kind === "integer" || field.kind === "number"
      ? field.unit
      : undefined;
  return (
    <div className="tool-option-field">
      <label htmlFor={id}>
        {unit ? `${field.label} (${unit})` : field.label}
      </label>
      {field.kind === "boolean" || field.kind === "enum" ? (
        <select
          {...attrs}
          value={value === undefined ? "" : `value:${String(value)}`}
          onChange={(e) => {
            const next = e.target.value;
            change(
              !next
                ? undefined
                : field.kind === "boolean"
                  ? next === "value:true"
                  : next.slice(6),
            );
          }}
        >
          <option value="">{inherit}</option>
          {field.kind === "boolean" ? (
            <>
              <option value="value:true">{msg("Oui")}</option>
              <option value="value:false">{msg("Non")}</option>
            </>
          ) : (
            field.choices.map(({ value, label }) => (
              <option value={`value:${value}`} key={value}>
                {label}
              </option>
            ))
          )}
        </select>
      ) : field.kind === "enum-list" ? (
        <select
          {...attrs}
          multiple
          value={Array.isArray(value) ? value : []}
          onChange={(e) =>
            change(
              Array.from(e.target.selectedOptions, (option) => option.value),
            )
          }
        >
          {field.choices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      ) : field.kind === "string-list" ? (
        <textarea
          {...attrs}
          value={listInput}
          onFocus={() => {
            editing.current = true;
          }}
          onBlur={() => {
            editing.current = false;
          }}
          onChange={(e) => {
            setListInput(e.target.value);
            change(parseListInput(e.target.value) ?? []);
          }}
        />
      ) : (
        <input
          {...attrs}
          value={value === undefined ? "" : String(value)}
          inputMode={
            field.kind === "integer"
              ? "numeric"
              : field.kind === "number"
                ? "decimal"
                : "text"
          }
          onChange={(e) =>
            change(
              field.kind === "number" || field.kind === "integer"
                ? parseNumberInput(e.target.value)
                : e.target.value,
            )
          }
        />
      )}
      <small id={`${id}-details`} className={error ? "error" : "muted"}>
        {error || (
          <>
            {field.description && <span>{field.description}</span>}
            <span>{inherit}</span>
          </>
        )}
      </small>
      {value !== undefined &&
        field.kind !== "boolean" &&
        field.kind !== "enum" && (
          <button type="button" onClick={() => change(undefined)}>
            {msg("Hériter")}
          </button>
        )}
    </div>
  );
}

export function QuoteToolOptions({ tools }: { tools?: QuotedTool[] }) {
  if (!tools?.length) return null;
  return (
    <details className="quote-tools">
      <summary>{msg("Outils et paramètres effectifs")}</summary>
      {tools.map(({ id, version, config, options }) => (
        <section key={id}>
          <strong>
            {id} · {version}
          </strong>
          {options?.length ? (
            <dl>
              {options.map(({ name, value, source }) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>
                    {value === undefined
                      ? msg("Valeur de l’outil")
                      : JSON.stringify(value)}
                    {source !== "request" && value !== undefined
                      ? msg(" (hérité)")
                      : ""}
                  </dd>
                </div>
              ))}
            </dl>
          ) : config && Object.keys(config).length ? (
            <dl>
              {Object.entries(config).map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{JSON.stringify(value)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted small">
              {msg("Paramètres par défaut de l’outil.")}
            </p>
          )}
        </section>
      ))}
    </details>
  );
}
