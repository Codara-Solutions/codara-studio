// A page read out of a tool call's arguments while the agent still writes them.

/** Studio's own tool, under whatever name an agent gives an MCP tool. */
export const drawsPage = (tool: unknown): boolean => typeof tool === "string" && /(?:^|_)codara_html_render$/.test(tool);

const MAX_DRAWN_CHARS = 512_000;

/** Reads `title` and `html` from the pieces of one JSON object, each character once. */
export class DrawingInput {
  title = "";
  private length = 0;
  private depth = 0;
  private key = "";
  private readsKey = false;
  private inString = false;
  /** What follows a backslash so far, or null. */
  private escape: string | null = null;

  /** Returns the HTML these characters add. */
  push(text: string): string {
    let html = "";
    const add = (char: string) => {
      if (this.depth !== 1) return;
      if (this.readsKey) this.key += char;
      else if (this.key === "title") this.title += char;
      else if (this.key === "html" && ++this.length <= MAX_DRAWN_CHARS) html += char;
    };
    for (const char of text) {
      if (this.escape !== null) {
        this.escape += char;
        if (this.escape[0] === "u" && this.escape.length < 5) continue;
        add(this.escape[0] === "u" ? String.fromCharCode(Number.parseInt(this.escape.slice(1), 16))
          : { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }[char] ?? char);
        this.escape = null;
      } else if (this.inString) {
        if (char === "\\") this.escape = "";
        else if (char === '"') this.inString = false;
        else add(char);
      } else if (char === '"') {
        this.inString = true;
        if (this.readsKey) this.key = "";
      } else if (char === "{" || char === "[") {
        this.depth += 1;
        this.readsKey = this.depth === 1;
      } else if (char === "}" || char === "]") this.depth -= 1;
      else if (this.depth === 1 && (char === "," || char === ":")) this.readsKey = char === ",";
    }
    return html;
  }
}
