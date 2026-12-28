// Words that carry no news in the Catch-up panel (DESIGN.md, "Catch-up
// panel"): an agent's "Resuming." or "Let me check.", and a request that only
// says go on ("resume!", "yes"). In English and Spanish, by the text's own
// words, no model. A sentence is filler only when all of it is: a short real
// answer ("Yes.", "Done, merged.", "It failed.") must never be hidden.

const words = (...list: string[]) => `(?:${list.join("|")})`;

// The end of "let me check ...": a few words, none that adds a reason, a
// condition or the user's part ("I'll start once you approve").
// String.raw text stays as written in the bundle, which must be ASCII: escape it there.
const TAIL = String.raw`(?:\s+(?!(?:you|your|once|if|when|until|unless|because|but|why|t\u00fa|tu|tus|cuando|si|porque|pero)\b)[^\s:;]+){0,6}`;
const REST = String.raw`(?:\s+${words(
  "now", "right now", "right away", "again", "on", "work", "working", "the work", "(?:on |with |to )?(?:it|this|that)", "(?:from )?where (?:i|we) left off",
  "ahora", "ahora mismo", "ya", "con (?:ello|eso|esto)", "a ello", "el trabajo", "(?:desde )?donde lo dejé", "trabajando",
)})*`;
const FILLER_RE = new RegExp(`^${words(
  `(?:(?:i'm|i am|i'll|i will|let me|estoy) )?${words(
    "resum(?:e|ing)", "continu(?:e|ing)", "proceed(?:ing)?", "carry(?:ing)? on", "pick(?:ing)? (?:this |it )?up", "start(?:ing)?", "begin(?:ning)?", "get(?:ting)? started",
    "check(?:ing)?", "look(?:ing)? into", "working on", "get(?:ting)? (?:on|to)",
    "reanudando", "reanudo", "retomando", "retomo", "continuando", "continúo", "continuo", "sigo", "prosigo", "empiezo", "empezando", "comienzo",
  )}${REST}`,
  `${words("let me", "i'll", "i will", "i'm going to")} (?:first |now |just |quickly |also )?${words(
    "check", "look", "see", "take a (?:quick |closer )?look", "have a look", "verify", "investigate", "dig", "read", "find out", "think")}${TAIL}`,
  `${words("déjame", "dejame", "voy a", "permíteme")} (?:primero )?${words("ver", "revisar", "mirar", "comprobar", "verificar", "investigar", "leer", "echar un vistazo")}(?:l[oae]s?)?${TAIL}`,
  "(?:i'm )?on it", "got it", "understood", "will do", "right away", "one (?:moment|sec|second)", "just a (?:moment|sec|second)", "hold on", "give me a (?:moment|sec|second|minute)",
  "(?:estoy )?en ello", "(?:ya )?voy", "voy a ello", "me pongo (?:con|a) (?:ello|eso)", "manos a la obra", "entendido", "enseguida", "ahora mismo", "un (?:momento|segundo)", "dame un (?:momento|segundo|minuto)",
)}$`, "iu");
// Said before filler they add nothing; alone they can be the answer.
const ACK_RE = /^(?:ok(?:ay)?|sure|alright|great|perfect|good|thanks|vale|claro|perfecto|genial|bien|de acuerdo|gracias)$/i;

/** Whether a sentence only says that work starts or goes on. */
export function catchUpIsFiller(sentence: string): boolean {
  const plain = sentence.replace(/\*\*|__|`/g, "").replace(/[’]/g, "'").replace(/\s+/g, " ").replace(/^[\s>-]+|[\s.!…:]+$/gu, "");
  if (!plain || plain.length > 100 || /[?.!:;]\s/.test(plain) || plain.endsWith("?")) return false;
  const clauses = plain.split(/,\s*|\s[-\u2013\u2014]\s/).map((clause) => clause.trim()).filter(Boolean);
  return clauses.some((clause) => FILLER_RE.test(clause)) && clauses.every((clause) => FILLER_RE.test(clause) || ACK_RE.test(clause));
}

const FIRST_SENTENCE_RE = /^\s*[^\n]*?(?:[.!?…]+(?:\*\*|__)?(?=\s|$)|(?=\n|$))/u;

/** A message from its first sentence that says something: "On it. The build failed." is "The build failed.". "" when none does. */
export function catchUpWithoutFiller(markdown: string): string {
  let text = markdown.trim();
  while (text) {
    const first = FIRST_SENTENCE_RE.exec(text)?.[0] ?? "";
    if (!first || !catchUpIsFiller(first)) break;
    text = text.slice(first.length).trim();
  }
  return text;
}

const TRIVIAL_REQUEST_RE = new RegExp(String.raw`^(?:${words(
  "ok(?:ay)?", "sure", "y", "yes", "yep", "yeah", "go", "go on", "go ahead", "do it", "keep going", "carry on", "continue", "resume", "proceed", "next", "done", "please", "thanks", "thank you",
  "sí", "si", "vale", "dale", "claro", "sigue", "continúa", "continua", "reanuda", "retoma", "adelante", "hazlo", "venga", "listo", "gracias", "por favor",
)}(?=[\s,.!?\u2026]|$)|[\s,.!?\u2026])+$`, "iu");

/** Whether a request only tells the agent to go on: it names no task of its own. */
export function catchUpTrivialRequest(request: string): boolean {
  return TRIVIAL_REQUEST_RE.test(request.trim());
}
