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
// Courtesies in front of what a message says: "Good question.", "Thanks, that's clear feedback, and you're right:".
const COURTESY_RE = new RegExp(`^(?:and |but |y |pero )?${words(
  "ok(?:ay)?|sure(?: thing)?|alright|great|perfect|good|absolutely|certainly|of course|vale|claro(?: que s\u00ed)?|perfecto|genial|bien|de acuerdo|por supuesto",
  "(?:many )?thanks(?: a lot| so much)?(?: for .{1,60})?|thank you(?: so much| very much)?(?: for .{1,60})?|(?:muchas )?gracias(?: por .{1,60})?",
  "(?:(?:that's|that is|this is) )?(?:an? )?(?:very |really )?(?:good|great|excellent|fair|nice|clear|helpful|useful) (?:question|point|catch|idea|feedback|call|report)",
  "(?:(?:es|eso es) )?(?:una? )?(?:muy )?(?:buen[ao]?|gran|excelente) (?:pregunta|punto|idea|observaci\u00f3n)",
  "(?:you're|you are) (?:absolutely |completely |totally |quite )?right|tienes (?:toda la )?raz\u00f3n",
  "sorry(?: about (?:that|this))?|my apologies|perd\u00f3n|disculpa",
)}$`, "iu");
const CLAUSE_RE = /^([^,.!:;\n]{2,90}?)(?:\s+[-\u2013\u2014]|[,.!:;])(?:\s+|$)/u;

function withoutCourtesy(text: string): string {
  let rest = text;
  for (let clause = CLAUSE_RE.exec(rest); clause && COURTESY_RE.test(clause[1].replace(/[\u2019]/g, "'").trim()); clause = CLAUSE_RE.exec(rest)) {
    rest = rest.slice(clause[0].length).trimStart();
  }
  return rest === text ? text : rest.charAt(0).toUpperCase() + rest.slice(1);
}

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
    const said = withoutCourtesy(text);
    // Nothing but a courtesy: it is all the message says.
    if (!said) break;
    text = said;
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

// Talk about the work instead of what came of it: "I'll review it once they
// finish", "Two builders are still running", "Voy a revisarlo cuando terminen".
const PROGRESS_RES = [
  /^(?:(?:now|next|then|so|and|also|meanwhile|first|but),?\s+)*(?:(?:i|we)(?:'ll| will|'m| am|'re| are) (?!done\b|finished\b|sorry\b)|let me\b|let's\b|(?:once|when|as soon as|after) (?:they|it|that|those|these|the|all|both|every)\b.*\b(?:finish|land|complete|report|return|done|ready|back|green)|waiting\b|next(?:,| (?:up|i|is|comes)\b))/i,
  /\bstill (?:running|waiting|working|going|building|pending|in progress|in flight|to come)\b|\bin progress\b|\bin flight\b|\bunder ?way\b|\bon (?:its|their) way\b|\bnothing new\b|\b(?:once|when|until) (?:they|it|that|those|these)(?:'s|'re| is| are| has| have)? (?:\w+ )?(?:finish|land|complete|done|ready|back|report)/i,
  /^\w+ of (?:the )?\w+ (?:\w+ )?(?:is|are) (?:back|in|done|finished|ready)$/i,
  /\b(?:not|isn't|aren't|hasn't|haven't|no) (?:[\w-]+ ){0,4}yet\b/i,
  /^(?!(?:nothing|everything|something|anything|during|string|spring|king|ring|thing)\b)[a-z-]+ing\b(?!.*\b(?:is|are|was|were|now|works?|worked|passes|passed|fails|failed|no longer|takes)\b)/i,
  /^(?:(?:ahora|luego|y|pero|mientras tanto|primero|despu\u00e9s),?\s+)*(?:voy a|vamos a|d\u00e9jame|estoy|estamos|sigo|seguimos|esperando|a la espera|(?!cuando\b)\p{L}+(?:ando|iendo)(?!\p{L})|\p{L}+r\u00e9(?!\p{L})|(?:cuando|en cuanto) (?:\p{L}+ )?(?:termin|acab|llegu))/iu,
  /\bsiguen? (?:en marcha|en curso|corriendo|trabajando|esperando|pendientes?)|\b(?:cuando|en cuanto) (?:termin|acab)en?|\ben (?:curso|marcha)\b|(?:todav\u00eda|a\u00fan) (?:no|est\u00e1n?|siguen?|queda)/iu,
];

/** Whether a sentence only says how the work goes: never a thing done. */
export function catchUpIsProgress(sentence: string): boolean {
  const plain = sentence.replace(/\*\*|__|`/g, "").replace(/[\u2019]/g, "'").trim();
  return catchUpIsFiller(plain) || PROGRESS_RES.some((re) => re.test(plain));
}
