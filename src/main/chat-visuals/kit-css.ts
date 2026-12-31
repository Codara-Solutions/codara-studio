// The look of a visual made of plain HTML. It sits in a cascade layer, so any
// rule of the page's own wins whatever its selector is.

export const KIT_CSS = `@layer codara {
*, ::before, ::after { box-sizing: border-box; }
:is(h1, h2, h3, h4, p, ul, ol, dl, dd, figure, blockquote, pre, fieldset, table) { margin: 0; }
:is(body, #codara-page, section, article, aside, form, figure, main, li, details, .columns > *, div[pick], div:not([class], [style], dl > div)) > * + * { margin-top: 12px; }
:is(body, #codara-page, [v-scope]) > * + :is(h1, h2, h3, section, article) { margin-top: 24px; }
:not(h1, h2, h3, h4) + :is(.controls, .stats, .chart, .columns, .wide), :is(.controls, .stats) + :not(h1, h2, h3, section) { margin-top: 18px !important; }
:is(h1, h2, h3, h4) + * { margin-top: 6px !important; }
:is(h1, h2) { font-size: 16px; line-height: 1.35; font-weight: 600; letter-spacing: -.01em; text-wrap: balance; }
:is(h3, h4) { font-size: 14px; font-weight: 600; }
p { text-wrap: pretty; }
:is(body, #codara-page, [v-scope], section) > small { display: block; }
small, figcaption, .muted { color: var(--muted-foreground); font-size: 12.5px; }
b, strong { font-weight: 600; }
a { color: var(--accent); text-underline-offset: 3px; }
hr { border: 0; border-top: 1px solid var(--border); margin: 20px 0; }
img, video, canvas { max-width: 100%; height: auto; border-radius: var(--radius); }
ul, ol { padding-left: 20px; }
li + li { margin-top: 5px; }
li::marker { color: var(--muted-foreground); }
code, kbd { font-size: .9em; }
:not(pre) > code, kbd { padding: 1px 5px; border-radius: 5px; background: var(--muted); -webkit-box-decoration-break: clone; }
kbd { border: 1px solid var(--border); }
mark { color: inherit; background: var(--accent-surface); border-radius: 3px; padding: 0 2px; }
output, td, dd, time { font-variant-numeric: tabular-nums; }
pre { overflow-x: auto; padding: 12px 14px; border-radius: var(--radius); background: var(--code-background); font-size: 12.5px; line-height: 1.6; tab-size: 2; }
pre.diff { padding-inline: 0; }
pre.diff > span { display: block; width: max-content; min-width: 100%; padding: 0 14px; }
pre.diff > .add { background: color-mix(in oklab, var(--success) 15%, transparent); }
pre.diff > .del { background: color-mix(in oklab, var(--destructive) 15%, transparent); }
pre.diff > .hunk { color: var(--muted-foreground); }
[hidden], [data-off], [v-for], template { display: none !important; }

button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 5px 12px; color: var(--foreground);
  background: var(--muted); border: 1px solid var(--border); border-radius: 8px; font: 500 13px/1.4 var(--font-sans); text-align: start; cursor: pointer; }
button:hover:not(:disabled) { background: var(--secondary); }
button:active:not(:disabled) { border-color: var(--input); }
button:disabled { color: var(--muted-foreground); cursor: default; opacity: .6; }
button.primary { color: var(--primary-foreground); background: var(--primary); border-color: transparent; }
button.primary:hover:not(:disabled) { background: color-mix(in oklab, var(--primary) 88%, var(--foreground)); }
label, button { vertical-align: bottom; }
label:not(:has(> input[type=range])) + button { margin-left: 16px; }

.controls, form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 14px 24px; }
.controls:not(:has(> label)) { gap: 8px; }
:is(.controls, form) > * { margin: 0 !important; }
:is(.controls, form) > :is(span, small, p) { align-self: center; }
:is(.controls, form) > label:has(> input[type=range]) { flex: 1 1 240px; }
fieldset { min-width: 0; padding: 0; border: 0; }
legend { padding: 0; margin-bottom: 6px; }
label, legend { color: var(--muted-foreground); font-size: 13px; }
label:has(> :is(input, select, textarea, .stepper, .tabs)) { display: inline-grid; justify-items: start; gap: 6px; min-width: 0; max-width: 100%; }
label:has(> input:is([type=checkbox], [type=radio])) { display: inline-flex; align-items: center; gap: 8px; min-height: 32px; color: var(--foreground); cursor: pointer; }
label:has(> input[type=range]) { display: grid; grid-template-columns: 1fr auto; justify-items: stretch; gap: 4px 12px; }
label > input[type=range] { grid-column: 1 / -1; grid-row: 2; }
label > output { grid-row: 1; grid-column: 2; }
label > output, .value { color: var(--foreground); font-weight: 600; }
input, select, textarea { color: var(--foreground); font: 400 14px/1.4 var(--font-sans); accent-color: var(--primary); }
input:not([type=checkbox], [type=radio], [type=range], [type=color]), select, textarea {
  max-width: 100%; min-height: 32px; padding: 5px 10px; background: var(--muted); border: 1px solid var(--border); border-radius: 8px; }
:is(input, select, textarea)::placeholder { color: var(--muted-foreground); }
input:is([type=checkbox], [type=radio]) { width: 16px; height: 16px; margin: 0; }
input[type=number] { width: 96px; font-variant-numeric: tabular-nums; }
input[type=number]::-webkit-inner-spin-button { appearance: none; }
input[type=range] { appearance: none; width: 100%; min-width: 60px; height: 32px; margin: 0; background: transparent; cursor: pointer; }
input[type=range]::-webkit-slider-runnable-track { height: 4px; border-radius: 4px; background: linear-gradient(var(--primary) 0 0) 0 / var(--at, 50%) 100% no-repeat var(--input); }
input[type=range]::-webkit-slider-thumb { appearance: none; width: 16px; height: 16px; margin-top: -6px; border: 0; border-radius: 50%; background: var(--primary); }
.stepper { display: inline-flex; align-items: center; min-height: 32px; background: var(--muted); border: 1px solid var(--border); border-radius: 8px; color: var(--muted-foreground); overflow: hidden; }
.stepper input[type=number] { width: 76px; min-height: 30px; padding: 0 10px; border: 0; background: none; font-weight: 600; }
.stepper .unit:first-child { padding-left: 10px; }
.stepper .unit:first-child + input { padding-left: 4px; }
.stepper .unit:last-child { padding-right: 10px; }
.stepper button { width: 32px; min-height: 30px; padding: 0; border: 0; border-radius: 0; background: none; color: var(--foreground); font-size: 16px; }
.stepper button + input { width: 44px; padding: 0; text-align: center; }
.tabs { display: inline-flex; flex-wrap: wrap; gap: 2px; max-width: 100%; padding: 1px; border: 1px solid var(--border); border-radius: 10px; }
.tabs button { min-height: 28px; padding: 3px 11px; border: 0; background: none; color: var(--muted-foreground); }
.tabs button:hover { color: var(--foreground); background: none; }
.tabs button[aria-checked=true] { color: var(--foreground); background: var(--secondary); }

.table { overflow-x: auto; }
/* Always in sight: it is the only sign that there is more to the side. */
:is(.table, .wide, pre)::-webkit-scrollbar { height: 6px; }
:is(.table, .wide, pre)::-webkit-scrollbar-thumb { background: var(--input); border-radius: 6px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
caption { padding-bottom: 6px; text-align: start; color: var(--muted-foreground); }
th, td { padding: 8px 12px; text-align: start; vertical-align: top; border-bottom: 1px solid var(--border); }
:is(th, td):first-child { padding-left: 0; }
:is(th, td):last-child { padding-right: 0; }
tbody tr:last-child > * { border-bottom: 0; }
tfoot > tr > * { border-top: 1px solid var(--input); border-bottom: 0; font-weight: 600; }
@property --more { syntax: "<length>"; inherits: false; initial-value: 0px; }
@keyframes codara-more { from { --more: 36px; } }
/* Fades out where there is more to the side. */
:is(.table, .wide) { -webkit-mask: linear-gradient(to right, #000 calc(100% - var(--more)), transparent); animation: codara-more linear; animation-timeline: scroll(self x); }
:is(thead th, tr:not(:has(td)) > th) { color: var(--muted-foreground); font-weight: 500; vertical-align: bottom; }
tbody th { font-weight: 500; }
:is(th, td).num { text-align: end; white-space: nowrap; }
tr:is(.best, [aria-pressed=true]) > * { background: var(--accent-surface); }
tr:is(.best, [aria-pressed=true]) > :first-child { box-shadow: -10px 0 var(--accent-surface); }

dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 20px; }
dt { color: var(--muted-foreground); }
.stats { display: flex; flex-wrap: wrap; gap: 14px 36px; }
.stats dt { font-size: 12.5px; }
.stats dd { font-size: 22px; line-height: 1.3; font-weight: 600; letter-spacing: -.02em; }
.stats dd small { display: block; font-weight: 400; letter-spacing: 0; line-height: 1.5; }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr)); gap: 20px 24px; }
.columns:has(> [pick]) { gap: 12px; }
.columns > * { min-width: 0; margin: 0 !important; }
.columns > :not([pick]) { padding-top: 12px; border-top: 1px solid var(--border); }
.columns > .best { border-top: 2px solid var(--accent); padding-top: 11px; }
[pick]:not(svg *, tr) { padding: 14px; border: 1px solid var(--border); border-radius: 10px; cursor: pointer; }
tr[pick] { cursor: pointer; }
tr[pick]:hover > * { background: var(--muted); }
[pick]:not(svg *, tr):hover { border-color: var(--input); }
[pick][aria-pressed=true]:not(svg *, tr) { border-color: var(--accent); background: var(--accent-surface); }
aside { padding: 11px 14px; border: 1px solid var(--border); border-radius: 10px; }
aside.ok { background: color-mix(in oklab, var(--success) 9%, transparent); border-color: color-mix(in oklab, var(--success) 35%, transparent); }
aside.warn { background: color-mix(in oklab, var(--warning) 9%, transparent); border-color: color-mix(in oklab, var(--warning) 35%, transparent); }
aside.bad { background: color-mix(in oklab, var(--destructive) 9%, transparent); border-color: color-mix(in oklab, var(--destructive) 35%, transparent); }
.tag { display: inline-block; padding: 1px 7px; border-radius: 6px; background: var(--muted); color: var(--muted-foreground); font-size: 12px; font-weight: 500; white-space: nowrap; }
.tag.ok, .ok:is(td, dd, span:not(.tag), b) { color: var(--success); }
.tag.warn, .warn:is(td, dd, span:not(.tag), b) { color: var(--warning); }
.tag.bad, .bad:is(td, dd, span:not(.tag), b) { color: var(--destructive); }
progress, meter { appearance: none; width: 100%; height: 6px; border: 0; border-radius: 6px; overflow: hidden; background: var(--secondary); }
progress::-webkit-progress-bar { background: var(--secondary); }
progress::-webkit-progress-value { background: var(--primary); }
summary { cursor: pointer; font-weight: 500; }
summary::marker { color: var(--muted-foreground); }
details { padding: 9px 0; border-block: 1px solid var(--border); }
details + details { margin-top: 0 !important; border-top: 0; }

.checklist { padding: 0; list-style: none; }
.checklist > li { position: relative; margin: 0; padding: 7px 0 7px 28px; border-bottom: 1px solid var(--border); cursor: pointer; }
.checklist > li:last-child { border: 0; }
.checklist > li > * { margin-top: 0; }
.checklist > li > input:first-child { position: absolute; left: 0; top: 10px; }
.checklist > li:has(> input:first-child:checked) { color: var(--muted-foreground); text-decoration: line-through var(--input); }
.progress { display: flex; align-items: center; gap: 12px; color: var(--muted-foreground); font-size: 12.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.progress + .checklist { margin-top: 4px; }
.steps, .timeline, .flow { padding: 0; list-style: none; counter-reset: step; }
:is(.steps, .timeline) > li { position: relative; margin: 0; padding: 0 0 18px 34px; }
:is(.steps, .timeline) > li:last-child { padding-bottom: 0; }
:is(.steps, .timeline) > li > * { margin-top: 2px; }
.steps > li::before { counter-increment: step; content: counter(step); position: absolute; left: 0; top: -1px; width: 22px; height: 22px; border: 1px solid var(--input); border-radius: 50%;
  color: var(--muted-foreground); font: 500 11.5px/20px var(--font-sans); text-align: center; font-variant-numeric: tabular-nums; }
:is(.steps, .timeline) > li:not(:last-child)::after { content: ""; position: absolute; left: 11px; top: 25px; bottom: 3px; width: 1px; background: var(--border); }
.timeline > li { padding-left: 24px; }
.timeline > li::before { content: ""; position: absolute; left: 3px; top: 7px; width: 7px; height: 7px; border-radius: 50%; background: var(--input); }
.timeline > li:not(:last-child)::after { left: 6px; top: 19px; bottom: -4px; }
.timeline time { margin-right: 8px; color: var(--muted-foreground); font-size: 12.5px; }
:is(.steps, .timeline) > .now::before { color: var(--primary-foreground); background: var(--primary); border-color: transparent; }
.steps > .done::before { content: "\\2713"; color: var(--success); }
:is(.steps, .timeline) > .bad::before { color: var(--background); background: var(--destructive); border-color: transparent; }
.flow { display: flex; gap: 26px; }
.flow > li { position: relative; flex: 1 1 0; min-width: 0; margin: 0; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; font-size: 13px; overflow-wrap: break-word; }
.flow > li > * { margin-top: 3px; }
.flow > li > :is(b, strong):first-child { display: block; }
.flow > li:not(:last-child)::after { content: ""; position: absolute; right: -16px; top: calc(50% - 4px); width: 7px; height: 7px; border: solid var(--muted-foreground); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); }
.flow > .now { border-color: var(--accent); background: var(--accent-surface); }
.flow > .bad { border-color: var(--destructive); background: var(--destructive-surface); }

svg[viewBox] { display: block; width: 100%; height: auto; max-height: 420px; overflow: visible; }
.wide { overflow: auto hidden; }
.wide > svg { min-width: var(--least); }
svg text { fill: var(--foreground); stroke: none; font: 400 12px var(--font-sans); }
svg.lines { fill: none; stroke: var(--foreground); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
svg [pick] { cursor: pointer; pointer-events: all; transition: opacity .15s; }
svg [pick]:hover { opacity: .75; }
svg:has([pick][aria-pressed=true]) [pick][aria-pressed=false] { opacity: .28; }
svg.lines [pick][aria-pressed=true] { stroke: var(--accent); }
svg [pick] { outline: 0 !important; }
svg [pick]:focus-visible :is(path, circle, rect, line, ellipse, polygon, polyline) { stroke: var(--ring); }

.chart { min-width: 0; }
.chart svg { display: block; overflow: visible; max-height: none; }
.chart text { fill: var(--muted-foreground); font-size: 11px; font-variant-numeric: tabular-nums; }
.chart text.name { fill: var(--foreground); }
.chart line { stroke: var(--border); shape-rendering: crispEdges; }
.chart line.base { stroke: var(--input); }
.chart circle { stroke: var(--background); stroke-width: 2; }
.chart .band { fill: var(--foreground); opacity: .06; }
.plot { position: relative; margin: 0 !important; border-radius: 6px; touch-action: pan-y; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; padding-bottom: 10px; color: var(--muted-foreground); font-size: 12px; }
:is(.legend, .readout) span { display: flex; align-items: center; gap: 6px; }
:is(.legend, .readout) i { flex: none; width: 9px; height: 9px; border-radius: 3px; }
.readout { position: absolute; z-index: 2; margin: 0 !important; max-width: 60%; padding: 7px 10px; pointer-events: none; background: var(--secondary); border: 1px solid var(--border); border-radius: 8px; color: var(--muted-foreground); font-size: 12px; }
.readout b { color: var(--foreground); font-variant-numeric: tabular-nums; }

@media (max-width: 520px) {
  .flow { flex-direction: column; }
  .flow > li:not(:last-child)::after { right: auto; left: calc(50% - 4px); top: auto; bottom: -15px; transform: rotate(135deg); }
  .table > table { width: max-content; min-width: 100%; }
  .table :is(th, td) { max-width: 150px; }
  .table tr > :first-child:not([colspan]) { position: sticky; left: 0; max-width: 112px; background: var(--background); }
  .table tr:is(.best, [aria-pressed=true]) > :first-child { background: linear-gradient(var(--accent-surface) 0 0) var(--background); }
  .stats { gap: 12px 28px; }
  .stats dd { font-size: 19px; }
  th, td { padding: 7px 8px; }
}
@media (prefers-reduced-motion: no-preference) {
  #codara-page > * { animation: codara-in .18s ease-out; }
  @keyframes codara-in { from { opacity: 0; } }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
}
`;
