import JSZip from "jszip";

// pptx-preview draws a deck from a narrow reading of the package: it knows no
// inherited bullets or body text sizes, reads only the East Asian font of a
// run, gives a chart without written colours none at all, and draws nothing
// for the chart types it does not know. This writes what the file leaves
// implied into a copy of the package, in memory, before the library reads it.
// The file on disk is never touched.

const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const C = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const NS = `xmlns:a="${A}" xmlns:c="${C}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;

/** The library lays out one of these per chart; two in one plot would lose the other's data. */
const DRAWN_CHARTS = /^c:(line|line3D|area|area3D|bar|bar3D|pie|pie3D|doughnut)Chart$/;
/** The bullet characters the library knows; it draws a square for any other. */
const KNOWN_BULLETS = new Set(["n", "l", "u", "p", "ü", "Ø", "•"]);
const MAX_POINTS = 5000;
/** The nearest shape the library draws for a common one it leaves out, whose text would float on nothing. */
const NEAREST_SHAPE: [RegExp, string][] = [
  [/^flowChart(Decision|Sort)$/, "diamond"],
  [/^(flowChart(Terminator|AlternateProcess)|wedgeRoundRectCallout)$/, "roundRect"],
  [/^(cloud(Callout)?|flowChart(Connector|Or|SummingJunction)|wedgeEllipseCallout)$/, "ellipse"],
  [/^(flowChart(?!Process$)|wedgeRect|(accent|border)+Callout)/i, "rect"],
];

type Styles = Map<number, Element>;
interface Master {
  fonts: { major: string; minor: string };
  body: Styles;
}

const kids = (el: Element | null | undefined, name?: string) =>
  Array.from(el?.children ?? []).filter((child) => !name || child.nodeName === name);
const kid = (el: Element | null | undefined, ...path: string[]): Element | undefined =>
  path.reduce<Element | undefined>((at, name) => kids(at, name)[0], el ?? undefined);
const all = (root: Document | Element, name: string) => Array.from(root.getElementsByTagName(name));

function parse(xml: string): Document | null {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  return doc.getElementsByTagName("parsererror").length ? null : doc;
}

function make(doc: Document, xml: string): Element {
  return doc.importNode(parse(`<x ${NS}>${xml}</x>`)!.documentElement.firstElementChild!, true);
}

const text = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const isBullet = (el: Element) => /^a:bu(None|Char|AutoNum|Blip)$/.test(el.nodeName);

/** `over` on top of `under`: its attributes and its children, a bullet replacing any other bullet. */
function mergeStyle(under: Element | undefined, over: Element | undefined): Element | undefined {
  if (!under || !over) return (over ?? under)?.cloneNode(true) as Element | undefined;
  const merged = under.cloneNode(true) as Element;
  for (const { name, value } of Array.from(over.attributes)) merged.setAttribute(name, value);
  for (const child of kids(over)) {
    const old = kids(merged).find((el) => el.nodeName === child.nodeName || (isBullet(el) && isBullet(child)));
    const next = child.nodeName === "a:defRPr" ? mergeStyle(old, child)! : child.cloneNode(true);
    if (old) old.replaceWith(next);
    else merged.append(next);
  }
  return merged;
}

/** A list style's nine levels, over `under`. */
function levels(list: Element | undefined, under?: Styles): Styles {
  const out: Styles = new Map();
  for (let level = 0; level < 9; level++) {
    const merged = mergeStyle(under?.get(level), kid(list, `a:lvl${level + 1}pPr`));
    if (merged) out.set(level, merged);
  }
  return out;
}

const placeholder = (shape: Element | null | undefined) => kid(shape, "p:nvSpPr", "p:nvPr", "p:ph");
const isTitle = (ph: Element | undefined) => /^(title|ctrTitle)$/.test(ph?.getAttribute("type") ?? "");
/** A placeholder whose text follows the master's body style: not a title, nor the date, footer and number. */
const isBody = (ph: Element | undefined) => !!ph && !isTitle(ph) && !/^(dt|ftr|sldNum|hdr)$/.test(ph.getAttribute("type") ?? "");
const phKey = (ph: Element) => ph.getAttribute("idx") ?? ph.getAttribute("type") ?? "";

/** The library reads a run's font from a:ea alone, and only on the run itself. */
function setFont(run: Element, inherited: Element | undefined, title: boolean, fonts: Master["fonts"]): void {
  const doc = run.ownerDocument;
  let props = kid(run, "a:rPr");
  if (!props) run.prepend((props = doc.createElementNS(A, "a:rPr")));
  const named =
    kid(props, "a:latin")?.getAttribute("typeface") ?? kid(inherited, "a:defRPr", "a:latin")?.getAttribute("typeface");
  const font = !named ? (title ? fonts.major : fonts.minor) : named.startsWith("+mj") ? fonts.major : named.startsWith("+mn") ? fonts.minor : named;
  const name = font.replace(/[^\p{L}\p{N} _-]/gu, "");
  kid(props, "a:ea")?.remove();
  const ea = doc.createElementNS(A, "a:ea");
  // Carlito has Calibri's widths, so lines break where the author saw them.
  ea.setAttribute("typeface", `${name ? `'${name}', ` : ""}${/^Calibri/.test(name) ? "Carlito, " : ""}'Helvetica Neue', Arial, sans-serif`);
  props.append(ea);
}

function repairText(root: Document, fonts: Master["fonts"], layout?: Map<string, Styles>): void {
  for (const name of ["a:rPr", "a:defRPr", "a:endParaRPr"]) {
    for (const props of all(root, name)) {
      for (const flag of ["b", "i"]) if (props.getAttribute(flag) === "true") props.setAttribute(flag, "1");
    }
  }
  for (const paragraph of all(root, "a:p")) {
    const shape = paragraph.closest("sp");
    const ph = placeholder(shape);
    const styles = ph && isBody(ph) ? layout?.get(phKey(ph)) : undefined;
    let props = kid(paragraph, "a:pPr");
    const level = Number(props?.getAttribute("lvl") ?? 0) || 0;
    const style = mergeStyle(styles?.get(level), kid(shape, "p:txBody", "a:lstStyle", `a:lvl${level + 1}pPr`));
    for (const run of kids(paragraph, "a:r")) setFont(run, style, isTitle(ph), fonts);
    const inherited = kids(style).find(isBullet);
    if (inherited && !kids(props).some(isBullet)) {
      if (!props) paragraph.prepend((props = root.createElementNS(A, "a:pPr")));
      props.append(root.importNode(inherited, true));
    }
    const bullet = kid(props, "a:buChar");
    if (bullet && !KNOWN_BULLETS.has(bullet.getAttribute("char") ?? "")) bullet.setAttribute("char", "•");
  }
}

/** Colours, a title and every point of a chart; false for one the library cannot draw. */
function repairChart(doc: Document): boolean {
  const chart = kid(doc.documentElement, "c:chart");
  const plots = kids(kid(chart, "c:plotArea")).filter((el) => el.nodeName.endsWith("Chart"));
  if (!chart || plots.length !== 1 || !DRAWN_CHARTS.test(plots[0].nodeName)) return false;
  const plot = plots[0];
  const series = kids(plot, "c:ser");
  if (series.length === 0) return false;
  const accent = (i: number) => make(doc, `<a:solidFill><a:schemeClr val="accent${(i % 6) + 1}"/></a:solidFill>`);
  const paint = (owner: Element, i: number) => {
    let props = kid(owner, "c:spPr");
    if (!props) owner.append((props = doc.createElementNS(C, "c:spPr")));
    if (!kid(props, "a:solidFill") && !kid(props, "a:ln", "a:solidFill")) props.append(accent(i));
    // A bar's outline is not its colour, a line's is.
    else if (!kid(props, "a:solidFill") && !plot.nodeName.startsWith("c:line")) props.append(accent(i));
  };
  series.forEach((ser, i) => {
    paint(ser, i);
    // An empty cell has no point in the file: without one, every later value moves a category to the left.
    const cache = kid(ser, "c:val", "c:numRef", "c:numCache");
    const count = Math.min(MAX_POINTS, Number(kid(cache, "c:ptCount")?.getAttribute("val")) || 0);
    const points = new Map(kids(cache, "c:pt").map((pt) => [Number(pt.getAttribute("idx")), pt]));
    for (let at = 0; at < count; at++) cache?.append(points.get(at) ?? make(doc, `<c:pt idx="${at}"><c:v/></c:pt>`));
    if (!/^c:(pie|doughnut)/.test(plot.nodeName)) return;
    const slices = new Map(kids(ser, "c:dPt").map((pt) => [Number(kid(pt, "c:idx")?.getAttribute("val")), pt]));
    for (let at = 0; at < count; at++) {
      const slice = slices.get(at) ?? make(doc, `<c:dPt><c:idx val="${at}"/></c:dPt>`);
      paint(slice, at);
      ser.append(slice);
    }
  });
  if (!all(kid(chart, "c:title") ?? doc.createElementNS(C, "c:x"), "a:t").length) {
    const only = series.length === 1 && kid(chart, "c:autoTitleDeleted")?.getAttribute("val") !== "1";
    const name = only ? kid(series[0], "c:tx", "c:strRef", "c:strCache", "c:pt", "c:v")?.textContent : "";
    kid(chart, "c:title")?.remove();
    // Never empty: the library puts words of its own there.
    chart.prepend(make(doc, `<c:title><c:tx><c:rich><a:p><a:r><a:t>${text(name || " ")}</a:t></a:r></a:p></c:rich></c:tx></c:title>`));
  }
  return true;
}

/** A framed line of text where a chart that cannot be drawn sits. */
function chartNote(doc: Document, frame: Element): Element {
  const place = kid(frame, "p:xfrm");
  const at = (name: string, a: string, b: string) =>
    `<a:${name} ${a}="${Number(kid(place, `a:${name}`)?.getAttribute(a)) || 0}" ${b}="${Number(kid(place, `a:${name}`)?.getAttribute(b)) || 0}"/>`;
  return make(
    doc,
    `<p:sp><p:nvSpPr><p:cNvPr id="0" name="Chart"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>${at("off", "x", "y")}${at("ext", "cx", "cy")}</a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="F2F2F2"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="BFBFBF"/></a:solidFill></a:ln></p:spPr>` +
      `<p:txBody><a:bodyPr anchor="ctr"/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="1400"><a:solidFill><a:srgbClr val="595959"/></a:solidFill></a:rPr><a:t>This chart can't be shown here</a:t></a:r></a:p></p:txBody></p:sp>`,
  );
}

// PowerPoint's default table style. Files made by other tools name it without
// carrying it, and their tables then draw with no lines or header.
const DEFAULT_TABLE = "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}";
const tableFill = (tint = "") => `<a:fill><a:solidFill><a:schemeClr val="accent1">${tint && `<a:tint val="${tint}"/>`}</a:schemeClr></a:solidFill></a:fill>`;
const tableText = (colour: string, bold = "") => `<a:tcTxStyle${bold}><a:schemeClr val="${colour}"/></a:tcTxStyle>`;
const tableHead = (name: string) => `<a:${name}>${tableText("lt1", ' b="on"')}<a:tcStyle><a:tcBdr/>${tableFill()}</a:tcStyle></a:${name}>`;
const DEFAULT_TABLE_STYLE =
  `<a:tblStyle styleId="${DEFAULT_TABLE}" styleName="Medium Style 2 - Accent 1"><a:wholeTbl>${tableText("dk1")}<a:tcStyle><a:tcBdr>` +
  ["left", "right", "top", "bottom", "insideH", "insideV"]
    .map((side) => `<a:${side}><a:ln w="12700"><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:ln></a:${side}>`)
    .join("") +
  `</a:tcBdr>${tableFill("20000")}</a:tcStyle></a:wholeTbl><a:band1H><a:tcStyle><a:tcBdr/>${tableFill("40000")}</a:tcStyle></a:band1H>` +
  `${tableHead("lastCol")}${tableHead("firstCol")}${tableHead("lastRow")}${tableHead("firstRow")}</a:tblStyle>`;

export async function repairDeck(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(bytes);
  const read = async (path: string) => {
    const entry = zip.file(path);
    return entry ? parse(await entry.async("string")) : null;
  };
  const write = (path: string, doc: Document) => zip.file(path, new XMLSerializer().serializeToString(doc));
  const relsPath = (path: string) => path.replace(/([^/]+)$/, "_rels/$1.rels");
  /** A part's relations: id, kind (the end of its type) and the part it points at. */
  const relations = async (path: string) => {
    const doc = await read(relsPath(path));
    return (doc ? all(doc, "Relationship") : []).map((rel) => ({
      id: rel.getAttribute("Id"),
      kind: rel.getAttribute("Type")?.split("/").pop(),
      target: new URL(rel.getAttribute("Target") ?? "", `file:///${path}`).pathname.slice(1),
    }));
  };
  const related = async (path: string, kind: string) => (await relations(path)).find((rel) => rel.kind === kind)?.target ?? "";
  const parts = (folder: string) => Object.keys(zip.files).filter((path) => new RegExp(`^ppt/${folder}/[^/]+\\.xml$`).test(path));

  const masters = new Map<string, Master>();
  for (const path of parts("slideMasters")) {
    const doc = await read(path);
    if (!doc) continue;
    const theme = await read(await related(path, "theme"));
    const font = (name: string) => (theme && kid(all(theme, name)[0], "a:latin")?.getAttribute("typeface")) || "";
    const fonts = { major: font("a:majorFont"), minor: font("a:minorFont") };
    const bodyShape = all(doc, "p:sp").find((shape) => placeholder(shape)?.getAttribute("type") === "body");
    const body = levels(kid(bodyShape, "p:txBody", "a:lstStyle"), levels(all(doc, "p:bodyStyle")[0]));
    masters.set(path, { fonts, body });
    repairText(doc, fonts);
    write(path, doc);
  }

  const layouts = new Map<string, { master: Master; styles: Map<string, Styles> }>();
  for (const path of parts("slideLayouts")) {
    const doc = await read(path);
    const master = masters.get(await related(path, "slideMaster"));
    if (!doc || !master) continue;
    const styles = new Map<string, Styles>();
    for (const shape of all(doc, "p:sp")) {
      const ph = placeholder(shape);
      const body = kid(shape, "p:txBody");
      if (!ph || !body || !isBody(ph)) continue;
      const merged = levels(kid(body, "a:lstStyle"), master.body);
      styles.set(phKey(ph), merged);
      const list = doc.createElementNS(A, "a:lstStyle");
      merged.forEach((style) => {
        const copy = doc.importNode(style, true);
        // Bullets go on the paragraphs: the library cannot turn an inherited one off.
        kids(copy).filter(isBullet).forEach((el) => el.remove());
        list.append(copy);
      });
      kid(body, "a:lstStyle")?.remove();
      body.insertBefore(list, kid(body, "a:bodyPr")?.nextSibling ?? body.firstChild);
    }
    layouts.set(path, { master, styles });
    repairText(doc, master.fonts, styles);
    write(path, doc);
  }

  const drawable = new Map<string, boolean>();
  for (const path of parts("charts")) {
    const doc = await read(path);
    if (!doc || doc.documentElement.nodeName !== "c:chartSpace") continue;
    drawable.set(path, repairChart(doc));
    // The library shows a chart's words as written, so "R&amp;D" must be stored as "R&D".
    zip.file(path, new XMLSerializer().serializeToString(doc).replace(/&amp;(?!(lt|gt|quot|amp);)/g, "&"));
  }

  for (const path of parts("slides")) {
    const doc = await read(path);
    if (!doc) continue;
    const layout = layouts.get(await related(path, "slideLayout"));
    // What a newer PowerPoint drew carries a plain copy for older readers.
    for (const choice of all(doc, "mc:AlternateContent")) choice.replaceWith(...kids(kid(choice, "mc:Fallback")));
    const rels = await relations(path);
    for (const frame of all(doc, "p:graphicFrame")) {
      const id = all(frame, "c:chart")[0]?.getAttribute("r:id");
      if (id && drawable.get(rels.find((rel) => rel.id === id)?.target ?? "") === false) frame.replaceWith(chartNote(doc, frame));
    }
    for (const shape of all(doc, "a:prstGeom")) {
      const nearest = NEAREST_SHAPE.find(([name]) => name.test(shape.getAttribute("prst") ?? ""));
      if (!nearest) continue;
      shape.setAttribute("prst", nearest[1]);
      // The old shape's handles mean nothing on the new one.
      kid(shape, "a:avLst")?.replaceChildren();
    }
    repairText(doc, layout?.master.fonts ?? { major: "", minor: "" }, layout?.styles);
    write(path, doc);
  }

  const tables = await read("ppt/tableStyles.xml");
  if (tables && !all(tables, "a:tblStyle").some((style) => style.getAttribute("styleId") === DEFAULT_TABLE)) {
    tables.documentElement.append(make(tables, DEFAULT_TABLE_STYLE));
    write("ppt/tableStyles.xml", tables);
  }

  await orderSlides();
  return zip.generateAsync({ type: "arraybuffer", compression: "STORE" });

  /** The library goes by the number in a slide's file name, the deck by its own list. */
  async function orderSlides() {
    const deck = await read("ppt/presentation.xml");
    const rels = await relations("ppt/presentation.xml");
    const shown = (deck ? all(deck, "p:sldId") : []).map((slide) => rels.find((rel) => rel.id === slide.getAttribute("r:id"))?.target ?? "");
    const number = (path: string) => Number(/slide(\d+)\.xml$/.exec(path)?.[1]);
    const names = [...shown].sort((a, b) => number(a) - number(b));
    if (names.some((name) => !number(name) || !zip.file(name)) || names.every((name, i) => name === shown[i])) return;
    const contents = await Promise.all(
      shown.map(async (path) => [await zip.file(path)!.async("string"), await zip.file(relsPath(path))?.async("string")] as const),
    );
    contents.forEach(([slide, slideRels], i) => {
      zip.file(names[i], slide);
      if (slideRels) zip.file(relsPath(names[i]), slideRels);
    });
  }
}
