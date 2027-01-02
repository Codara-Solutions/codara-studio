import type { ChatQuestion } from "@shared/chat-engine";
import { filled, record, records, text, type Json } from "./values";

/** `other`: the free-text field an agent puts beside a choice. */
interface Field { id: string; list: boolean; choices: Set<string>; other?: string }

export interface QuestionForm {
  questions: ChatQuestion[];
  content(answers: Record<string, string[]>): Json;
}

function options(schema: Json): ChatQuestion["options"] {
  const titled = records(schema.oneOf ?? schema.anyOf).flatMap((entry) => {
    const id = text(entry.const);
    return id === undefined ? [] : [{
      id, label: filled(entry.title) ?? id,
      ...(filled(entry.description) ? { description: entry.description as string } : {}),
    }];
  });
  if (titled.length) return titled;
  return Array.isArray(schema.enum) ? schema.enum.filter((id): id is string => typeof id === "string").map((id) => ({ id, label: id })) : [];
}

/**
 * The form as questions, or null when it asks for something a question cannot
 * hold (numbers, switches, formats) and has to be shown as a form.
 */
export function questionForm(message: string, schema: unknown): QuestionForm | null {
  const properties = Object.entries(record(record(schema).properties)).map(([id, value]) => [id, record(value)] as const);
  if (properties.length === 0) return null;
  const ids = new Set(properties.map(([id]) => id));
  const questions: ChatQuestion[] = [];
  const fields: Field[] = [];
  for (const [id, property] of properties) {
    const owner = /^(.+?)__?other$/.exec(id)?.[1];
    if (owner && ids.has(owner) && property.type === "string") continue;
    const list = property.type === "array";
    if (!list && property.type !== "string") return null;
    if (property.format !== undefined || property.pattern !== undefined) return null;
    const choices = options(list ? record(property.items) : property);
    if (list && choices.length === 0) return null;
    const other = [`${id}_other`, `${id}__other`].find((name) => ids.has(name));
    questions.push({
      id, text: filled(property.title) ?? filled(property.description) ?? message, options: choices,
      multiple: list, allowOther: !!other || choices.length === 0,
    });
    fields.push({ id, list, choices: new Set(choices.map((choice) => choice.id)), other });
  }
  // One question whose words are only in the message, as in a plain "pick one".
  if (questions.length === 1 && message && !filled(record(properties[0][1]).title)) questions[0].text = message;
  return {
    questions,
    content(answers) {
      const content: Json = {};
      for (const { id, list, choices, other } of fields) {
        const given = (answers[id] ?? []).filter((answer) => answer.trim());
        const picked = given.filter((answer) => choices.has(answer));
        const typed = given.filter((answer) => !choices.has(answer)).join(", ");
        if (list) {
          if (picked.length) content[id] = picked;
        } else if (picked.length) content[id] = picked[0];
        if (!typed) continue;
        if (other) content[other] = typed;
        else if (!list) content[id] = typed;
      }
      return content;
    },
  };
}

export const answered = (answers: Record<string, string[]>): boolean =>
  Object.values(answers).some((given) => given.some((answer) => answer.trim()));
