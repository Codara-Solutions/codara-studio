import { useEffect, useId, useRef, useState } from "react";
import { formFields, initialValues, readForm, type FormField, type FormValues } from "./formSchema";

function Field({ item, value, error, disabled, change }: {
  item: FormField;
  value: FormValues[string];
  error?: string;
  disabled: boolean;
  change(value: FormValues[string]): void;
}) {
  const id = useId();
  const described = [item.description && id + "-help", error && id + "-error"].filter(Boolean).join(" ") || undefined;
  const common = { id, disabled, "aria-describedby": described, "aria-invalid": !!error, "aria-required": item.required };
  const label = <>{item.label}{!item.required && item.kind !== "boolean" && <small>Optional</small>}</>;
  const notes = <>
    {item.description && <p id={id + "-help"} className="ce-quiet">{item.description}</p>}
    {error && <p id={id + "-error"} className="ce-field-error">{error}</p>}
  </>;
  if (item.kind === "boolean") return <div className="ce-field">
    <label className="ce-choice"><input {...common} type="checkbox" checked={value === true} onChange={event => change(event.target.checked)} /><span>{label}</span></label>
    {notes}
  </div>;
  if (item.kind === "choices" || item.kind === "choice" && item.options.length <= 6) {
    const chosen = Array.isArray(value) ? value : [value as string];
    const multiple = item.kind === "choices";
    return <fieldset className="ce-field" aria-describedby={described} disabled={disabled}>
      <legend>{label}</legend>
      {item.options.map((option, index) => <label key={option.value} className="ce-choice">
        <input id={index ? undefined : id} type={multiple ? "checkbox" : "radio"} name={id} checked={chosen.includes(option.value)} onChange={event => change(
          !multiple ? option.value : event.target.checked ? [...chosen, option.value] : chosen.filter(entry => entry !== option.value))} />
        <span>{option.label}</span>
      </label>)}
      {notes}
    </fieldset>;
  }
  return <div className="ce-field">
    <label htmlFor={id}>{label}</label>
    {item.kind === "choice" ? <select {...common} value={value as string} onChange={event => change(event.target.value)}>
      <option value="">Choose…</option>
      {item.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select> : item.kind === "json" ? <textarea {...common} className="is-mono" rows={4} spellCheck={false} placeholder="JSON" value={value as string} onChange={event => change(event.target.value)} />
      : <input {...common} value={value as string} onChange={event => change(event.target.value)} autoComplete="off"
        type={item.kind === "number" ? "text" : item.format === "email" ? "email" : item.format === "uri" ? "url" : item.format === "date" ? "date" : item.format === "date-time" ? "datetime-local" : "text"}
        inputMode={item.kind === "number" ? item.integer ? "numeric" : "decimal" : undefined} />}
    {notes}
  </div>;
}

export function SchemaForm({ schema, disabled, submit, decline }: {
  schema: unknown;
  disabled: boolean;
  submit(content: Record<string, unknown>): void;
  decline(): void;
}) {
  const [fields] = useState(() => formFields(schema));
  const [values, setValues] = useState(() => initialValues(fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    form.current?.querySelector<HTMLElement>("[aria-invalid=true], fieldset:has(.ce-field-error) input")?.focus();
  }, [errors]);
  return <form ref={form} noValidate onSubmit={event => {
    event.preventDefault();
    const result = readForm(fields, values);
    setErrors(result.errors);
    if (!Object.keys(result.errors).length) submit(result.content);
  }}>
    {fields.length > 0 && <div className="ce-fields">
      {fields.map(item => <Field key={item.name} item={item} value={values[item.name]} error={errors[item.name]} disabled={disabled}
        change={value => setValues(current => ({ ...current, [item.name]: value }))} />)}
    </div>}
    <footer>
      <button type="button" className="ce-btn" disabled={disabled} onClick={decline}>Decline</button>
      <button type="submit" className="ce-btn is-primary" disabled={disabled}>{fields.length ? "Send" : "Accept"}</button>
    </footer>
  </form>;
}
