// What an agent reads once, before its first page.

import { VISUAL_COLUMN_WIDTH } from "@shared/chat-html";

export const KIT_GUIDE = `Draw when seeing or trying it beats reading it: things to compare, numbers to play with, parts, steps, a flow, a layout. A fact, a short answer, prose or code to copy stays text. Often a sentence or two plus one small visual is best.

Send an HTML fragment (no doctype, html or body). Plain HTML already looks finished: h2, h3, p, table, ul, dl, details, pre, button, inputs, small. Write no CSS for it. The user watches it appear as you write, so put the most useful thing first and <script> last. ${VISUAL_COLUMN_WIDTH}px wide or less, on the chat's background: no page title, outer box or side padding. No emoji, gradients or shadows. Sentence case, few words.

LIVE VALUES (Vue syntax, no setup). Every control with a name is a value.
<label>Guests <input type="number" name="guests" value="4" min="1" max="20"></label>
<label>Tip <input type="range" name="tip" value="18" max="30" unit="%"></label>
<p>Each pays {{ money(bill * (1 + tip/100) / guests) }}</p>
Numbers, sliders and lists of numbers give numbers, a tick box true or false. Also :attr, :class="{best: x.id == plan}", :style, @click="step++", v-if, v-else, v-for="(x, i) in list" (rows, options, cards and SVG too), v-model.
More values, lists and functions: v-scope="{step: 0, rows: [...], get total() { return this.guests * 2 }}" on any element serves the whole page. Inside it write this.guests, elsewhere just guests. Put a long one low on the page, so the first parts show while you write. In a <script>, the same values are state.step. Helpers: money(n, "EUR"), num(n, digits). Values survive a restart. Keep data in one list and loop over it.

CONTROLS
number input: gets - and + (with unit="$" a plain field). range: shows its value.
<select name="view" class="tabs"><option>All<option>Frame</select>: a row to pick one from. Show what fits with v-if="view == 'Frame'".
<div class="controls">: controls side by side.
pick="name=value" on any element, also an SVG group: click selects it, its siblings dim. For parts of a drawing and for options. In a loop: pick="plan={{ p.id }}". Start with one chosen: v-scope="{plan: 'a'}".

PARTS
<dl class="stats"><div><dt>Total<dd>$120</div></dl>: key figures, 4 at most.
<ul class="checklist"><li>: tick boxes with progress, ticks are kept. <ol class="steps"> or <ol class="timeline"> with <time>; li class="done", "now" or "bad".
<ol class="flow"><li><b>Cause</b> detail: boxes with arrows, 5 at most.
<div class="columns"><section>: side by side; class="best" marks one. tr class="best" too.
<aside class="ok|warn|bad">: one remark. <span class="tag ok|warn|bad">. <pre class="diff">: + and - lines.
<div chart="bar|stack|line|area" unit="$" data="{x: ['Jan','Feb'], Sales: [12, 15]}"></div>: data can use live values: {x: rows.map(r => r.name), Cost: rows.map(r => r.cost)}.

DRAWINGS: <svg viewBox="0 0 700 260"> fits the width; class="lines" draws outlines in the text color. Text 12 to 14, labels clear of lines, and a <title> in each pick group.

TALKING BACK
<button ask="Use {{ db }} for the app">Choose {{ db }}</button> puts that text in the user's message box; they can add to it and send it.
<button copy="#list">Copy list</button> copies an element, or the text given.

COLORS for your own CSS: --foreground, --muted-foreground, --border, --muted, --accent, --success, --warning, --destructive, --chart-1 to --chart-6. No vh units. No iframes.

The page is checked before it is shown: if something is wrong you get the list, and fix it with edits: [{find, replace}].`;
