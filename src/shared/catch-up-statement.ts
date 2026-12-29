// Which of an agent's sentences can stand alone as a line of Done (DESIGN.md,
// "Catch-up panel"): it names a thing that changed or was found. "It's fixed,
// please try again" does not; "The drawer opens on phones again" does. Also
// what a rail note says is done, apart from what is still going on. English
// and Spanish, by the words themselves, no model: a sentence is taken, cut at
// one of its own clauses, or dropped, never rewritten. Pure, for main and the
// renderer; scripts/test-catch-up-story.cjs runs it.

import { catchUpSentences, catchUpToldToDo } from "./catch-up-brief";
import { catchUpIsProgress } from "./catch-up-filler";

export interface CatchUpStatement {
  text: string;
  /** Only that something ended or its checks passed: used when nothing better was said. */
  weak: boolean;
  /** It is a part of the sentence, so an "it" in the next one may mean the rest. */
  part: boolean;
}

// \b does not see an accented letter, so words that can end in one stop at END.
const END = String.raw`(?![\p{L}\p{N}])`;

const LEAD_RE = new RegExp(String.raw`^(?:(?:yes|yep|yeah|no|nope|done|fixed|good news|s\u00ed|hecho|listo|arreglado|buenas noticias)\s*(?:[,.:;!]|\s[-\u2013\u2014])\s*(?=\S)|(?:test |check )?(?:results?|tests?|checks?|status|summary|resultados?|pruebas|resumen)\s*:\s+)`, "iu");

const TALK_RE = new RegExp(String.raw`^(?:(?:and|but|so|now|then|y|pero|ahora),?\s+)*(?:${[
  String.raw`(?:you|you're|you'll|you've|you'd|your turn|please|sorry|thanks|feel free|let me know|tell me|go (?:ahead|in|through|to|back)|have a look|take a look|enjoy|if you(?: want| like|'d like| prefer| need)|(?:try|check|test|see|look|remember|note)(?=\s+(?:it|this|that|them|again|at|for|the|if|whether|out|how|to)\b))`,
  String.raw`there(?:'s| is| was| are| were) (?:nothing|no need)\b`,
  String.raw`(?:i|we)(?:'d| can| could| would| may| might| recommend| suggest)\b`,
  String.raw`(?:puedes|podr\u00edas|tienes|est\u00e1s|debes|prueba|pru\u00e9bal[oa]|dale|dime|av\u00edsame|mira|si (?:quieres|prefieres)|por favor|perd\u00f3n|gracias|puedo|podr\u00eda|recomiendo|sugiero|no (?:hay|hab\u00eda|hac\u00eda|hace) (?:nada|falta))`,
].join("|")})${END}`, "iu");

// A list is coming: the line itself says nothing of it.
const LISTS_RE = new RegExp(String.raw`^(?:here(?:'s| is| are)|below|these are|in (?:this )?order|next steps?|what (?:to|you|we|i|changed|is left)|things? to|(?:two|three|four|five|six|several|a few|some|\d+) (?:things|points|steps|notes|changes|ideas|options|questions|fixes)[^.]{0,30}$|(?:aqu\u00ed|a continuaci\u00f3n|est[oa]s son|pr\u00f3ximos pasos|qu\u00e9 (?:probar|cambi\u00f3)|(?:dos|tres|cuatro|cinco|varias) (?:cosas|puntos|pasos)[^.]{0,30}$))${END}`, "iu");

// Its subject is in the sentence before, or nowhere.
const PRONOUN_RE = new RegExp(String.raw`^(?:(?:and|but|so|now|then|also|y|pero|ahora|ya|tambi\u00e9n),?\s+)*(?:${[
  "it|it's|they|they're|he|she|that's|everything|nothing|something",
  String.raw`(?:this|that|these|those|both|all|neither|none)(?=\s+(?:is|are|was|were|has|have|had|will|should|can|now|works?|does|did|means|good|done|set|of (?:it|them))\b)|all (?:good|done|set|clear|green)`,
  String.raw`(?:todo|esto|eso|est\u00e1n?|estaban?|qued\u00f3|queda|funcionan?|es|era|fue|son|ya|sirve|nada)`,
].join("|")})${END}`, "iu");

const ENDED_RE = /^(?:(?:the|all|la|el|las|los|your|my|tu|mi)\s+)?(?:[\w-]+\s+){1,4}(?:is|are|has|have|est\u00e1n?)(?: now| all| ya)?\s+(?:ready|finished|done|complete|completed|over|running|started|list[oa]s?|terminad[oa]s?)(?:\s+(?:to|for|para)\b.*)?$/iu;
const CHECK_RE = /\b(?:tests?|checks?|specs?|suites?|typecheck|lint|ci|pruebas?|comprobaciones)\b(?=.*\b(?:pass(?:es|ed|ing)?|green|clean|ok|pasan?|pasaron|verdes?)\b)/iu;
/** Checks that passed are evidence for a change; a sentence that names a cause or a place is a finding. */
const isCheck = (text: string) => CHECK_RE.test(text) && !/\b(?:on its own|alone|only|because|again|now|solo|porque|ahora)\b/i.test(text);

// The end of a sentence that turns to the user or to work still going on.
const TAIL_RE = new RegExp(String.raw`(?:,?\s+(?:please|so you can|por favor|as\u00ed que ya puedes)|(?:,\s+(?:(?:and|so|but|y|pero|as\u00ed que)\s+)?|\s+(?:and|y)\s+)(?:you can|you may|you should|try (?:it|again)|go ahead|let me know|ya puedes|puedes|pru\u00e9bal[oa]|(?:the|its|el|la|los|las)\s+(?:[\w-]+\s+){1,4}?(?:is|are|est\u00e1n?)\s+(?:still\s+|now\s+)?(?:running|building|going|waiting|corriendo|en marcha)|(?:now\s+)?(?:running|waiting|testing|checking|building|opening|esperando|probando)))${END}.*$`, "iu");

// Words that name nothing: grammar, states, courtesies and names for any work at all.
const EMPTY = new Set((
  "a an the this that these those it its they them he she i we you your yours my our me us and or but so if as at by for from in into of off on onto out over to up with within without about after before again also just now then there here still already first last next more most very all any both each every some no not " +
  "is are was were be been being am has have had do does did will would can could should may might must " +
  "done ready finished finish complete completed fixed fix good great fine ok okay well works work working worked made make changed change changes updated update updates added merged opened open closed shipped pushed committed landed live green pass passes passed passing success successful successfully " +
  "try tried please thanks thing things task tasks job step steps part parts result results everything nothing something way time news found cause reason problem issue " +
  "el la los las un una unos unas de del al y o pero que en con sin por para es son era fue ser est\u00e1 est\u00e1n esto eso ya lo le les se su sus mi tu tus me te no s\u00ed muy m\u00e1s todo toda todos todas ahora tambi\u00e9n otra vez " +
  "listo lista listos listas hecho hecha terminado terminada arreglado arreglada corregido corregida cambiado cambiada actualizado actualizada funciona funcionan pasa pasan prueba cosa cosas tarea causa problema fallo paso pasos cambio cambios nada bien"
).split(" "));

/** What a sentence is about: its words but for grammar, states and courtesies. */
export function catchUpTopic(text: string): Set<string> {
  const words = text.toLowerCase().replace(/[\u2019]/g, "'").match(/[#\p{L}\p{N}][\p{L}\p{N}._/-]*/gu) ?? [];
  return new Set(words.map((word) => word.replace(/[._/-]+$/, "")).filter((word) => word.length > 1 && !EMPTY.has(word))
    .map((word) => (word.length > 3 ? word.replace(/(?<!s)s$/, "") : word)));
}

/** Whether two lines are about the same thing: most of what the shorter one names is in the other. */
export function catchUpSameTopic(a: string, b: string): boolean {
  const [small, large] = [catchUpTopic(a), catchUpTopic(b)].sort((x, y) => x.size - y.size);
  if (!small.size) return true;
  const shared = [...small].filter((word) => large.has(word)).length;
  return small.size === 1 ? shared === 1 && large.size <= 2 : shared / small.size > 0.6;
}

const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function standing(clause: string): string | null {
  const text = clause.replace(LEAD_RE, "").replace(TAIL_RE, "").trim();
  if (!text || /[?\uff1f]["')\]]*$/.test(text) || TALK_RE.test(text) || LISTS_RE.test(text) || PRONOUN_RE.test(text)) return null;
  if (catchUpIsProgress(text) || !catchUpTopic(text).size || catchUpToldToDo(text, true) !== null) return null;
  return upper(text);
}

/** The part of a sentence that names a thing that changed or was found, in its own words; null when none does. */
export function catchUpStatement(sentence: string): CatchUpStatement | null {
  const said = sentence.replace(/[\u2019]/g, "'").trim();
  const found = (text: string | null) => (text ? { text, weak: ENDED_RE.test(text.replace(/[.!]+$/, "")) || isCheck(text), part: !said.endsWith(text.slice(1)) } : null);
  const whole = standing(said);
  if (whole) return found(whole);
  const [, ...rest] = said.split(/:\s+|\s[-\u2013\u2014]\s/);
  for (const clause of rest) {
    const text = standing(clause);
    if (text) return found(text);
  }
  // A clause of a longer sentence stands alone only with a subject and a verb
  // of its own, and never without the condition it hangs on.
  if (/\b(?:if|when|once|unless|until|si|cuando|hasta)\b/i.test(said)) return null;
  for (const clause of said.split(/,\s+(?:(?:and|but|y|pero)\s+)?/).slice(1)) {
    const text = /^(?:your|the|all|\d+|tus?|el|la|los|las)\s.*\s(?:is|are|was|were|has|have|est\u00e1n?|fue|fueron)\s/iu.test(clause) ? standing(clause) : null;
    if (text) return found(text);
  }
  return null;
}

/** Whether a sentence says more than the line it would stand under. */
export function catchUpAdds(sentence: string, line: string, part = false): boolean {
  const text = sentence.replace(/[\u2019]/g, "'").replace(LEAD_RE, "").trim();
  if (!text || /[?\uff1f]$/.test(text) || TALK_RE.test(text) || LISTS_RE.test(text) || catchUpIsProgress(text) || catchUpToldToDo(text, true) !== null) return false;
  if (part && PRONOUN_RE.test(text)) return false;
  const known = catchUpTopic(line);
  return [...catchUpTopic(text)].some((word) => !known.has(word));
}

const NOT_PAST = "need|speed|embed|feed|seed|proceed|exceed|indeed|hundred|shared|related|detailed|advanced|nested|embedded|expected|required|supposed|started|asked|tried|planned|scheduled|queued|paused|blocked|delayed|unneeded|limited|unused";
const PAST = String.raw`(?:(?!(?:${NOT_PAST})${END})\p{L}{2,}ed|built|made|wrote|written|found|sent|cut|split|done|ready|live|green|works?|pass(?:es)?|ran|shown|hidden|kept|rebuilt|rewritten|drawn|fits?|\p{L}{2,}(?:ad|id)[oa]s?|hech[oa]s?|abiert[oa]s?|escrit[oa]s?|list[oa]s?|pasan?|funcionan?|\p{L}{3,}\u00f3)${END}`;
const PAST_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])${PAST}`, "iu");
const STARTS_PAST_RE = new RegExp(String.raw`^(?:(?:i|we|i've|we've|all|now|ya)\s+)?(?:${PAST}|\p{L}{3,}[\u00e9\u00ed]${END})`, "iu");
const OPEN_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:blocked|waiting|waits|needs?|pending|to be|will|should|must|not|cannot|[a-z]+n't|until|almost|nearly|half|partly|about to|next|bloquead[oa]s?|esperando|faltan?|pendientes?|todav\u00eda|a\u00fan|casi|no)${END}`, "iu");
const NEVER_PAST_RE = /\b(?:not|to be)\b|n't\b/i;

const isDone = (clause: string) => !catchUpIsProgress(clause) && !NEVER_PAST_RE.test(clause) &&
  (STARTS_PAST_RE.test(clause) || /\b(?:no longer|ya no)\b/i.test(clause) || (PAST_RE.test(clause) && !OPEN_RE.test(clause)));

/** A rail note, without what it says is left: the parts that are done, and the words on what goes on. */
export function catchUpNoteParts(note: string): { done: string[]; doing: string } {
  const done: string[] = [];
  const doing: string[] = [];
  for (const sentence of catchUpSentences(note)) {
    for (const clause of sentence.split(/;\s+|\s[-\u2013\u2014]\s/)) {
      let said = clause.replace(/[\s.;,]+$/, "").trim();
      const open: string[] = [];
      for (let cut = said; said; said = cut) {
        const last = /^(.*\S)(?:,\s+(?:(?:and|y)\s+)?|\s+(?:and|y)\s+(?=now\b|ahora\b|\p{L}+ing\b))(.+?)$/iu.exec(said);
        if (!last || !(OPEN_RE.test(last[2]) || catchUpIsProgress(last[2].replace(/^(?:now|ahora)\s+/i, "")))) break;
        open.unshift(last[2]);
        cut = last[1];
      }
      if (said && isDone(said)) done.push(said);
      else if (said) open.unshift(said);
      if (open.length) doing.push(open.join(", "));
    }
  }
  return done.length ? { done, doing: doing.join("; ") } : { done, doing: note };
}
