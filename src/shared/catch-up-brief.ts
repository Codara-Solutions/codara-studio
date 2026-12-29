// What the Catch-up panel's brief says of one request and one message
// (DESIGN.md, "Catch-up panel"): the request in its own parts, the message's
// opening statement with the points that follow it, and what the message told
// the user to do. Whole sentences of their own words, in their own order; no
// model. Pure, so scripts/test-catch-up-brief.cjs runs it without the app.

import { catchUpAnswerMarkdown, catchUpIsTitle, catchUpNoResult, catchUpPlainText, catchUpRoutine, parseCatchUpReport } from "./catch-up";
import { catchUpIsFiller, catchUpTrivialRequest, catchUpWithoutFiller } from "./catch-up-filler";
import { catchUpResultWords } from "./catch-up-summary";
import { studioTypedMessage } from "./studio-message";

/** Past this a line is cut at a word. The state file checks the same limit. */
export const CATCH_UP_LINE_MAX = 600;
export const CATCH_UP_POINTS_MAX = 12;
// A shorter opening ("The command is ready.") takes the next sentence with it.
const SHORT_OPENING = 40;
const OPENING_MAX = 180;
const POINT_MAX = 220;

// Earlier versions attached a Chat image as a path, and resumed sessions still
// hold them. Anchored at whitespace so a slash-heavy message is not rescanned.
const CHAT_IMAGE_PATH_RE = /(^|\s)(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])*codara-chat-[\w-]+[\\/][1-9]\d?\.(?:png|jpg|webp)\b/g;

export interface CatchUpBrief {
  text: string;
  points: string[];
}

/** The prompt without the lines Studio typed into it (a queued line rides along). */
export function catchUpOwnText(prompt: string): string {
  return prompt
    .split(/\r?\n/)
    .filter((line) => studioTypedMessage(line) === null)
    .join("\n")
    .replace(/^(?:\s*\[Image \d+\])+/, "")
    .trim();
}

export function catchUpCutAtWord(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space >= head.length / 2 ? head.slice(0, space) : head).replace(/[\s.,;:\u2026]+$/u, "")}\u2026`;
}

// A short word that ends with a full stop but not a sentence.
const ABBREVIATION_RE = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|no|Mr|Ms|Mrs|Dr|St|p\. ?ej|Sr|Sra)\.$/i;

/** A stop ends a sentence only before a space or the end, so paths, versions and addresses stay whole; "..." ends none. */
export function catchUpSentences(flat: string): string[] {
  const out: string[] = [];
  for (const piece of flat.split(/(?<=(?<!\.)[.!?\uff1f]["'\u2019\u201d)\]]*)\s+/)) {
    const last = out.length - 1;
    if (last >= 0 && ABBREVIATION_RE.test(out[last])) out[last] = `${out[last]} ${piece}`;
    else if (piece) out.push(piece);
  }
  return out;
}

/** The first sentence, and those after it while they fit; always whole sentences. */
function pack(sentences: readonly string[], max: number, enough = max): { text: string; used: number } {
  let text = sentences[0] ?? "";
  let used = 1;
  while (used < sentences.length && text.length < enough && text.length + sentences[used].length < max) text += ` ${sentences[used++]}`;
  return { text: catchUpCutAtWord(text, CATCH_UP_LINE_MAX), used };
}

const LIST_MARK_RE = /^\s*(?:[-*+\u2022]|\d{1,2}[.)])\s+/;
const IMAGE_MARK_RE = /!?\[Image\b[^\]\n]*\](?:\([^)\n]*\))?/gi;
const GREETING_RE = /^(?:hi|hey|hello|hola|buenas|buenos d\u00edas|good (?:morning|afternoon|evening))(?:\s+[\p{L}]+)?[\s,.!]*$/iu;

/** "1 the menu fails 2 it sleeps too early": what comes before the first number, then each numbered part with its number. */
function numberedParts(text: string): string[] | null {
  const starts: number[] = [];
  for (const match of text.matchAll(/(^|\s)(\d{1,2})([.)]?)\s+(?=\S)/g)) {
    if (Number(match[2]) !== starts.length + 1) continue;
    const at = (match.index ?? 0) + match[1].length;
    // A bare 1 counts only where a line begins: "in 1 minute" numbers nothing.
    if (!starts.length && at > 0 && match[1] !== "\n" && !match[3]) continue;
    starts.push(at);
  }
  if (starts.length < 2) return null;
  const parts = [text.slice(0, starts[0]), ...starts.map((at, index) => text.slice(at, starts[index + 1]))].map((part) => part.replace(/\s+/g, " ").trim());
  // "1 of 2 tests fails" is no list.
  if (parts.slice(1).some((part) => part.split(" ").length < 4)) return null;
  return parts.filter(Boolean);
}

/** A request as its main ask, from the start of the message, and its other parts in order. */
export function catchUpRequest(prompt: string): CatchUpBrief {
  // Inline code is held aside while sentences are found: a "?" in it asks nothing.
  const codes: string[] = [];
  const own = catchUpOwnText(prompt)
    .replace(CHAT_IMAGE_PATH_RE, "$1 ")
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/`([^`\n]*)`/g, (_, code: string) => `\ue000${codes.push(code) - 1}\ue001`)
    .replace(IMAGE_MARK_RE, " ")
    .replace(/\*\*|__/g, "")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1");
  const lines = own.split(/\r?\n/).map((line) => catchUpPlainText(line).replace(/\s+/g, " ").trim()).filter(Boolean);
  const plain = (text: string) => catchUpCutAtWord(text.replace(/\ue000(\d+)\ue001/g, (_, index: string) => codes[Number(index)] ?? ""), CATCH_UP_LINE_MAX);
  let parts = numberedParts(lines.join("\n"));
  if (!parts) {
    const paragraphs = lines.map(catchUpSentences);
    // "Yes." or "Hey!" before the ask is not the ask.
    const says = (sentence: string) => !catchUpTrivialRequest(sentence) && !GREETING_RE.test(sentence) && !catchUpIsFiller(sentence);
    while (paragraphs.length && !says(paragraphs[0][0] ?? "")) {
      if (paragraphs.length === 1 && paragraphs[0].length < 2) break;
      paragraphs[0].shift();
      if (!paragraphs[0].length) paragraphs.shift();
    }
    const [first = [], ...rest] = paragraphs;
    const opening = pack(first, OPENING_MAX, SHORT_OPENING);
    parts = [opening.text, first.slice(opening.used).join(" "), ...rest.map((sentences) => sentences.join(" ").replace(/^[-*+\u2022]\s+/, ""))].filter(Boolean);
  }
  const [text = "", ...points] = parts.map(plain);
  return { text: text || (/\[Image\b/i.test(prompt) ? "Image" : ""), points: points.slice(0, CATCH_UP_POINTS_MAX) };
}

// "749 of 753 unit tests pass", "All checks are green", "Las pruebas pasan":
// evidence for an outcome, not one, unless the sentence also names one.
const CHECK_RE =
  /^(?:(?:all|both|the|every|todas?|todos?|las?|los?|\d[\d.,]*(?:\s*(?:of|\/|de)\s*(?:the\s+|las\s+|los\s+)?\d[\d.,]*)?)\s+)*(?:[\w-]+\s+){0,2}?(?:tests?|checks?|specs?|suites?|typecheck|lint|ci|build|pruebas?|comprobaciones)\b.*\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|clean|pasan?|pasaron|pas\u00f3|verdes?)(?![\p{L}])/iu;
const OUTCOME_RE = /\b(?:merged|fixed|shipped|deployed|released|published|live|fusionad[oa]|arreglad[oa]|publicad[oa]|desplegad[oa])\b/i;
const CHECK_WORD_RE = /\b(?:tests?|checks?|specs?|suites?|typecheck|lint|ci|build|pruebas?|comprobaciones)\b/i;
const isCheck = (text: string) => CHECK_RE.test(text) && !OUTCOME_RE.test(text);
// A line that only announces the list under it.
const INTRO_RE = /^(?:here(?:'s| is| are)|below (?:is|are)|aqu\u00ed (?:tienes|est\u00e1n?|van?)|est[oae]s? (?:es|son)|a continuaci\u00f3n)\b[^.!?]*:$/i;

interface Block {
  item: boolean;
  text: string;
}

/** A message's paragraphs and top-level list items, without titles, tables and what is nested under an item. */
function blocksOf(markdown: string): Block[] {
  const out: Block[] = [];
  let open: Block | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim() || catchUpIsTitle(line) || /^\s*(?:\||#{1,6}\s|[-*_]{3,}\s*$)/.test(line)) {
      open = null;
      continue;
    }
    const mark = LIST_MARK_RE.exec(line);
    if (mark) {
      if (/^\s{2,}/.test(line) && out.at(-1)?.item) {
        open = null;
        continue;
      }
      out.push((open = { item: true, text: line.slice(mark[0].length) }));
    } else if (open) open.text += `\n${line.trim()}`;
    else if (!/^\s{2,}/.test(line) || !out.at(-1)?.item) out.push((open = { item: false, text: line }));
  }
  return out;
}

const wordKey = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * A message as the panel sums it up: its opening statement, the points after
 * it, and its checks apart. `request` says whether the checks were what was
 * asked for. Null when the message has no news.
 */
export function catchUpAnswerBrief(message: string, request = ""): (CatchUpBrief & { checks?: string }) | null {
  const prose = catchUpWithoutFiller(message.replace(/```[\s\S]*?(?:```|$)/g, "\n"));
  if (!prose || catchUpNoResult(prose)) return null;
  const report = parseCatchUpReport(prose);
  const answer = catchUpAnswerMarkdown(prose);
  if (!answer && report.structured) return null;
  const labelled = new Set(report.md.verified.map((entry) => wordKey(catchUpResultWords(entry.split("\n")[0]))));
  const goingOn = new Set((report.running ?? []).map(wordKey));
  const said: { sentences: string[]; check: boolean }[] = [];
  for (const block of blocksOf(answer || prose)) {
    const words = catchUpResultWords(block.text);
    const key = wordKey(words);
    if (goingOn.has(key)) continue;
    const verified = [...labelled].some((entry) => entry && (key.startsWith(entry) || entry.startsWith(key) || key.endsWith(entry)));
    const sentences = catchUpSentences(words).filter((sentence) => !catchUpIsFiller(sentence) && !INTRO_RE.test(sentence));
    if (!sentences.length) continue;
    if (verified) said.push({ sentences, check: true });
    else {
      // Checks said in passing come apart from the statement they stand beside.
      const asked = CHECK_WORD_RE.test(request);
      const checks = asked ? [] : sentences.filter(isCheck);
      const rest = sentences.filter((sentence) => !checks.includes(sentence));
      if (rest.length) said.push({ sentences: rest, check: false });
      if (checks.length) said.push({ sentences: checks, check: true });
    }
  }
  const lead = said.find((entry) => !entry.check) ?? said[0];
  if (!lead) {
    const only = catchUpCutAtWord(catchUpResultWords(answer || prose), CATCH_UP_LINE_MAX);
    return only ? { text: only, points: [] } : null;
  }
  const opening = pack(lead.sentences, OPENING_MAX, SHORT_OPENING);
  const points: string[] = [];
  for (let at = opening.used; at < lead.sentences.length; ) {
    const next = pack(lead.sentences.slice(at), POINT_MAX);
    points.push(next.text);
    at += next.used;
  }
  for (const entry of said) if (entry !== lead && !entry.check) points.push(pack(entry.sentences, POINT_MAX).text);
  if (catchUpRoutine(opening.text) && !points.length) return null;
  const check = said.find((entry) => entry !== lead && entry.check);
  return {
    text: opening.text,
    points: points.filter((point) => !catchUpNoResult(point)).slice(0, CATCH_UP_POINTS_MAX),
    ...(check ? { checks: pack(check.sentences, POINT_MAX).text } : {}),
  };
}

const VERBS = String.raw`(?:run|open|restart|relaunch|quit|paste|type|enter|press|click|approve|sign in|log in|install|reload|copy|try|look at|ejecuta|abre|reinicia|pega|escribe|pulsa|haz clic en|aprueba|instala|recarga|copia|prueba|mira)`;
const OBJECT = String.raw`(?:this|that|these|it|the|your|again|to|in|into|with|esto|est[ea]|el|la|los|las|tu|en|con)\b|[\x60"~/]|\*\*`;
const TOLD_RE = new RegExp([
  // Said to the user outright: "you need to restart", "tienes que reiniciar".
  String.raw`\b(?:you(?:'ll| will)? (?:still |also |just )?(?:need|have) to (?!know\b)|you must|i need you to|(?<!no )(?:tienes|tendr\u00e1s|debes) (?:que )?(?=\p{L}+r\b)|necesito que)`,
  // A sentence that is an order (its opening clause needs the comma, or this backtracks for minutes): "Run this in your terminal", "To try it, open the app menu", "Abre la app".
  String.raw`^(?:(?:to|once|when|after|para|cuando) [^,.]{2,60},\s+)?(?:(?:now|then|next|first|please|just|ahora|luego|primero|por favor),?\s+){0,3}(?:${VERBS}\s+(?:${OBJECT})|(?:ejec\u00fata|\u00e1bre|rein\u00edcia|p\u00e9ga|pru\u00e9ba)l[oa]s?(?!\p{L})|(?:tell me|let me know|dime|av\u00edsame) (?:which|what|whether|how|cu\u00e1l|qu\u00e9|si|c\u00f3mo) (?!you think\b|it goes\b|te parece\b))`,
].join("|"), "iu");
// What he may do is not what he needs to do.
const OPTIONAL_RE = /\b(?:if you(?:'d)? (?:want|like|prefer|wish)|if needed|optional(?:ly)?|(?:don't|do not|no longer) (?:need|have)|nothing (?:else )?to do|si (?:quieres|prefieres)|opcional|no (?:hace falta|necesitas|tienes que))\b/i;
// An order to only look at something ("Click that line to open it and see") explains the screen; "Restart the app to see it" does not.
const LOOK_RE = /\b(?:click|press|open|look at|haz clic|pulsa|abre|mira)\b.* (?:to|and|para|y) (?:see|view|expand|read (?:more|it)|ver(?:l[oa]s?)?)\b/i;
const CHANGES_RE = /\b(?:run|restart|relaunch|quit|paste|install|reload|approve|sign in|log in|ejecuta|reinicia|pega|instala|recarga|aprueba)\b/i;
const NEEDED_RE = /\b(?:you(?:'ll| will)? (?:still |also |just )?(?:need|have) to|you must|i need you|tell me|let me know|tienes|tendrás|debes|necesito|dime|avísame)\b/i;
const ASKS_RE = /\b(?:you|your|should (?:i|we)|shall (?:i|we)|do (?:i|we)|want me|may i|can i|quieres|prefieres|puedes|puedo|debo|hago|te (?:parece|gustar\u00eda))\b.*\?$/i;

/** What a message told the user to do, or asked away from its end, in its own words; null when nothing. `looks` counts orders to only look at something too. */
export function catchUpToldToDo(markdown: string, looks = false): string | null {
  const paragraphs = markdown.replace(/\u2019/g, "'").split(/\r?\n[ \t]*\r?\n/);
  const texts = paragraphs.filter((entry) => !/^\s*```/.test(entry));
  for (const [index, paragraph] of paragraphs.entries()) {
    const code = /```[^\n]*\n\s*([^\n]+)/.exec(paragraph)?.[1] ?? (/^\s*```[^\n]*\n\s*([^\n]+)/.exec(paragraphs[index + 1] ?? "")?.[1]);
    for (const block of blocksOf(paragraph.replace(/```[\s\S]*?(?:```|$)/g, "\n"))) {
      // A list of changes reads like orders ("Close the socket first"): only "you need to" counts there.
      for (const sentence of catchUpSentences(block.text.replace(/\s+/g, " ").trim())) {
        const told = TOLD_RE.test(sentence) && (!block.item || /\b(?:you|tienes|tendr\u00e1s|debes|necesito)\b/i.test(sentence));
        const asked = !block.item && paragraph === texts.at(-1) && ASKS_RE.test(sentence);
        if ((!told && !asked) || OPTIONAL_RE.test(sentence)) continue;
        if (!looks && !asked && LOOK_RE.test(sentence) && !CHANGES_RE.test(sentence) && !NEEDED_RE.test(sentence)) continue;
        const words = catchUpResultWords(sentence);
        return catchUpCutAtWord(/:\s*$/.test(sentence) && code ? `${words.replace(/:$/, "")}: ${code.trim()}` : words, CATCH_UP_LINE_MAX);
      }
    }
  }
  return null;
}
