#!/usr/bin/env node
"use strict";

// The home page without its screen: the saved layout, the weather and status
// readers (no network: every answer is made here) and the week of limits.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-home-data-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

const outfile = path.join(TMP, "bundle.cjs");
const built = esbuild.build({
  stdin: {
    contents: `
      export * from "./src/shared/home-layout";
      export * from "./src/shared/home-custom";
      export { visualTheme } from "./src/shared/chat-html";
      export * from "./src/main/home/widget-library";
      export * from "./src/main/home/fetch-json";
      export * from "./src/main/home/weather";
      export * from "./src/main/home/service-status";
      export * from "./src/main/home/limit-week";
    `,
    resolveDir: ROOT, loader: "ts",
  },
  outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src/shared") },
});

const tests = [];
const test = (name, run) => tests.push([name, run]);
let home;

test("an untouched page is null and follows the connected accounts", () => {
  assert.equal(home.normalizeHomeLayout(undefined), null);
  assert.equal(home.normalizeHomeLayout({ items: "x" }), null);
  assert.deepEqual(home.defaultHomeItems(["openai-codex", "anthropic"]).map((item) => item.id),
    ["limits-anthropic", "limits-openai-codex", "activity", "usage", "weather", "status"]);
  assert.deepEqual(home.defaultHomeItems([]).map((item) => item.kind), ["activity", "usage", "weather", "status"]);
  // Removing every widget is a choice, not an untouched page.
  assert.deepEqual(home.normalizeHomeLayout({ items: [] }), { version: 1, items: [] });
});

test("a saved layout keeps order, size and settings and drops what is damaged", () => {
  const saved = home.normalizeHomeLayout({ version: 1, items: [
    { id: "weather", kind: "weather", size: "wide", settings: { place: { name: " Lyon ", latitude: 45.7, longitude: 4.8 }, unit: "kelvin", key: "secret" } },
    { id: "status", kind: "status", size: "huge", settings: { services: ["github", "claude", "evil"] } },
    { id: "status", kind: "usage", size: "small" },
    { id: "limits", kind: "limits", size: "small", settings: { provider: "nobody" } },
    { id: "bad id!", kind: "usage" }, { id: "x", kind: "unknown" }, null, 7,
    { id: "limits-xai", kind: "limits", size: "small", settings: { provider: "xai" } },
  ] });
  assert.deepEqual(saved.items, [
    { id: "weather", kind: "weather", size: "wide", settings: { place: { name: "Lyon", latitude: 45.7, longitude: 4.8 } } },
    { id: "status", kind: "status", size: "small", settings: { services: ["claude", "github"] } },
    { id: "limits-xai", kind: "limits", size: "small", settings: { provider: "xai" } },
  ]);
  assert.deepEqual(home.normalizeHomeLayout(JSON.parse(JSON.stringify(saved))), saved);
  assert.equal(home.normalizeHomeLayout({ items: Array.from({ length: 90 }, (_, i) => ({ id: `u${i}`, kind: "usage" })) }).items.length, home.MAX_HOME_WIDGETS);
});

test("each project keeps a page of its own", () => {
  const page = (...kinds) => ({ version: 1, items: kinds.map((kind) => ({ id: kind, kind, size: "small" })) });
  let pages = home.normalizeHomeLayouts({ a: page("usage"), b: { items: "x" }, "": page("usage"), c: null });
  assert.deepEqual(pages, { a: page("usage") });
  for (const broken of [undefined, null, [], "x"]) assert.deepEqual(home.normalizeHomeLayouts(broken), {});
  pages = home.withHomeLayout(pages, "b", page("status"));
  assert.deepEqual(pages, { a: page("usage"), b: page("status") });
  assert.deepEqual(Object.keys(home.withHomeLayout(pages, "a", page())), ["b", "a"], "the latest change is last");
  assert.deepEqual(home.withHomeLayout(pages, "a", null), { b: page("status") }, "a reset leaves the others alone");
  const many = home.normalizeHomeLayouts(Object.fromEntries(Array.from({ length: 230 }, (_, i) => [`w${i}`, page()])));
  assert.equal(Object.keys(many).length, home.MAX_HOME_LAYOUTS);
  assert.ok(many.w229 && !many.w0);
});

test("a worktree shows the page of the project it came from", () => {
  assert.equal(home.homePageKey({ cwd: "/code/shop/" }), "/code/shop");
  assert.equal(home.homePageKey({ cwd: "/trees/shop-fix", copyBranch: { repoCwd: "/code/shop" } }), "/code/shop");
  assert.equal(home.homePageKey({ cwd: "/" }), "/");
  assert.equal(home.homePageKey(null), "/");
});

test("a new page starts with the city chosen last", () => {
  const weather = (name) => ({ version: 1, items: [{ id: "weather", kind: "weather", size: "small", settings: { place: { name, latitude: 1, longitude: 2 } } }] });
  const settings = home.homeWeather({ a: weather("Lyon"), b: weather("Oslo"), c: { version: 1, items: [] } });
  assert.equal(settings.place.name, "Oslo");
  assert.deepEqual(home.defaultHomeItems([], settings).find((item) => item.kind === "weather").settings, settings);
  assert.equal(home.homeWeather({}), undefined);
});

const WIDGET = "w-0123456789ab";

test("a custom widget on a page is only its id in the library", () => {
  const items = (settings) => home.normalizeHomeLayout({ items: [{ id: "c1", kind: "custom", size: "wide", settings }] }).items;
  assert.deepEqual(items({ widget: WIDGET, html: "<p>hi</p>", hosts: ["x.com"] })[0].settings, { widget: WIDGET });
  for (const widget of [undefined, "", "../secrets", "w-XYZ", `${WIDGET}/..`]) assert.deepEqual(items({ widget }), []);
});

test("a new widget joins the page it was asked from, once, and leaves other pages alone", () => {
  const first = home.showCustomWidget({}, "/a", WIDGET);
  assert.deepEqual(Object.keys(first), ["/a"]);
  assert.deepEqual(first["/a"].items.at(-1), { id: `custom-${WIDGET}`, kind: "custom", size: "small", settings: { widget: WIDGET } });
  assert.ok(first["/a"].items.some((item) => item.kind === "activity"), "the default cards stay");
  assert.equal(home.showCustomWidget(first, "/a", WIDGET), null);
  const full = { "/a": { version: 1, items: Array.from({ length: home.MAX_HOME_WIDGETS }, (_, i) => ({ id: `u${i}`, kind: "usage", size: "small" })) } };
  assert.equal(home.showCustomWidget(full, "/a", WIDGET), null);
});

test("the widget library saves, changes in place, keeps state and deletes", async () => {
  const dir = path.join(TMP, "widgets");
  let changes = 0;
  const library = new home.WidgetLibrary(dir, () => { changes += 1; });
  assert.deepEqual(await library.list(), []);
  await assert.rejects(library.save({ html: "x" }), /name is required/);
  const trains = await library.save({ name: "  Trains\n home ", html: "<p>3</p>" });
  assert.match(trains.id, /^w-[0-9a-f]{12}$/);
  assert.equal(trains.name, "Trains home");
  await library.save({ name: "Alpha", html: "a" });
  assert.deepEqual((await library.list()).map((widget) => widget.name), ["Alpha", "Trains home"]);
  await assert.rejects(library.save({ name: "TRAINS HOME", html: "x" }), new RegExp(`already is .*${trains.id}`));
  await assert.rejects(library.save({ id: "w-ffffffffffff", name: "x", html: "x" }), /no widget with this id/);
  await assert.rejects(library.save({ id: "../../etc", name: "x", html: "x" }), /no widget with this id/);

  assert.equal(await library.saveState(trains.id, '{"done":[1]}'), true);
  const later = await library.save({ id: trains.id, html: "<p>5</p>" });
  assert.equal(later.name, "Trains home");
  assert.ok(later.updatedAt > trains.updatedAt);
  assert.equal(await library.html(trains.id), "<p>5</p>");
  assert.equal(await library.state(trains.id), '{"done":[1]}');
  assert.equal(await library.saveState(trains.id, "{broken"), false);
  assert.equal(await library.saveState(trains.id, JSON.stringify("x".repeat(70_000))), false);
  assert.equal(await library.saveState("w-ffffffffffff", "1"), false);

  fs.writeFileSync(path.join(dir, "w-aaaaaaaaaaaa.json"), "{half");
  assert.equal((await library.list()).length, 2, "a damaged record is left out");
  assert.equal(changes, 3);
  await library.delete(trains.id);
  await assert.rejects(library.delete("../x"), /no widget/);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(trains.id)), []);
  assert.equal(changes, 4);
});

test("a widget's page gets its state safely and only real state is kept", () => {
  const html = home.customWidgetDocument("<p>hi</p>", home.visualTheme("dark"), JSON.stringify("</script><b>"), true);
  assert.ok(!html.includes("</script><b>"));
  assert.ok(html.indexOf("codaraWidget") < html.indexOf("<p>hi</p>"));
  const message = (state) => ({ jsonrpc: "2.0", method: "codara/widget/save-state", params: { state } });
  assert.equal(home.readWidgetState(message("[1]")), "[1]");
  for (const bad of [null, "x", {}, message("{"), message(4), { ...message("[1]"), method: "other" }]) assert.equal(home.readWidgetState(bad), undefined);
});

test("moving clamps to the ends and new ids never clash", () => {
  const items = ["a", "b", "c"].map((id) => ({ id, kind: "usage", size: "small" }));
  const order = (list) => list.map((item) => item.id).join("");
  assert.equal(order(home.moveHomeItem(items, "a", 1)), "bac");
  assert.equal(order(home.moveHomeItem(items, "c", -4)), "cab");
  assert.equal(order(home.moveHomeItem(items, "a", 99)), "bca");
  assert.equal(order(home.moveHomeItem(items, "zz", 0)), "abc");
  assert.equal(home.newHomeItemId(items, "a"), "a-2");
  assert.equal(home.newHomeItemId([...items, { id: "a-2" }], "a"), "a-3");
  assert.equal(home.newHomeItemId(items, "weather"), "weather");
});

const FORECAST = {
  current: { time: "2026-12-27T22:30", temperature_2m: 30.8, apparent_temperature: 24, weather_code: 2, is_day: 0 },
  hourly: {
    time: Array.from({ length: 48 }, (_, i) => `2026-12-${i < 24 ? 27 : 28}T${String(i % 24).padStart(2, "0")}:00`),
    temperature_2m: Array.from({ length: 48 }, (_, i) => i), weather_code: Array.from({ length: 48 }, () => 71), is_day: Array.from({ length: 48 }, () => 1),
  },
  daily: { temperature_2m_max: [44, 40], temperature_2m_min: [31, 20] },
};

test("weather is read from the current hour on", () => {
  const weather = home.parseWeather(FORECAST, "fahrenheit");
  assert.equal(weather.temperature, 30.8);
  assert.equal(weather.feels, 24);
  assert.deepEqual([weather.high, weather.low, weather.look, weather.words, weather.night], [44, 31, "partly", "Partly cloudy", true]);
  assert.deepEqual(weather.hours[0], { time: "22:00", temperature: 22, look: "snow", night: false });
  assert.equal(weather.hours[2].time, "00:00");
  assert.equal(home.parseWeather({}, "celsius"), null);
  assert.equal(home.parseWeather({ ...FORECAST, daily: {} }, "celsius"), null);
  for (const [code, look] of [[0, "clear"], [45, "fog"], [61, "rain"], [81, "rain"], [86, "snow"], [96, "storm"], [1234, "cloudy"]]) {
    assert.equal(home.weatherLook(code).look, look);
  }
});

test("cities are told apart and damaged ones left out", () => {
  assert.deepEqual(home.parsePlaces({ results: [
    { name: "Springfield", admin1: "Illinois", country: "United States", latitude: 39.8, longitude: -89.6 },
    { name: "Nowhere", latitude: 900, longitude: 0 }, null,
    { name: "Monaco", country: "Monaco", latitude: 43.7, longitude: 7.4 },
  ] }), [
    { name: "Springfield", region: "Illinois, United States", latitude: 39.8, longitude: -89.6 },
    { name: "Monaco", latitude: 43.7, longitude: 7.4 },
  ]);
  assert.deepEqual(home.parsePlaces({}), []);
});

test("weather asks once per half hour, for a rounded place, and only with one", async () => {
  let now = 0;
  const asked = [];
  const reader = new home.WeatherReader(async (url) => { asked.push(url); return FORECAST; }, () => now);
  assert.equal((await reader.at({ unit: "celsius" })).ok, false);
  assert.equal(asked.length, 0);
  const place = { latitude: 39.80172, longitude: -89.64371, unit: "celsius", name: "ignored" };
  const [first] = await Promise.all([reader.at(place), reader.at(place)]);
  assert.equal(first.ok, true);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=39\.80&longitude=-89\.64&/);
  now = 29 * 60_000;
  await reader.at(place);
  assert.equal(asked.length, 1);
  now = 31 * 60_000;
  await reader.at(place);
  assert.equal(asked.length, 2);
  await reader.at({ ...place, unit: "fahrenheit" });
  assert.match(asked[2], /temperature_unit=fahrenheit/);
  await reader.places("a");
  assert.equal(asked.length, 3);
  await reader.places("São Paulo & co");
  assert.match(asked[3], /^https:\/\/geocoding-api\.open-meteo\.com\/v1\/search\?name=S%C3%A3o\+Paulo\+%26\+co&count=6/);
});

test("a failed read says so and is tried again", async () => {
  let fail = true;
  const reader = new home.WeatherReader(async () => { if (fail) throw new Error("offline"); return FORECAST; });
  assert.deepEqual(Object.keys(await reader.at({ latitude: 1, longitude: 1 })), ["ok", "error"]);
  fail = false;
  assert.equal((await reader.at({ latitude: 1, longitude: 1 })).ok, true);
});

const PAGE = {
  status: { description: "Partially Degraded Service", indicator: "minor" },
  components: [
    { name: "claude.ai", status: "operational" }, { name: "Claude API", status: "degraded_performance" },
    { name: "Login", status: "operational" }, { name: "Login", status: "partial_outage" },
    { name: "Group", status: "major_outage", group: true }, { name: "Quiet", status: "operational", only_show_if_degraded: true },
    { name: "Visit www.example.com for more information", status: "operational" }, { name: "Odd", status: "constructor" },
    { name: "Batch", status: "under_maintenance" },
  ],
};

test("a status page gives its parts, worst state first in line", () => {
  assert.deepEqual(home.parseServiceStatus("claude", PAGE), {
    service: "claude", state: "down", headline: "Partially Degraded Service",
    parts: [
      { name: "claude.ai", state: "up" }, { name: "Claude API", state: "slow" }, { name: "Login", state: "down" }, { name: "Batch", state: "maintenance" },
    ],
  });
  assert.equal(home.parseServiceStatus("claude", { status: { indicator: "critical" }, components: [{ name: "A", status: "operational" }] }).state, "down");
  assert.equal(home.parseServiceStatus("claude", {}), null);
});

test("services are read from their fixed pages, kept, and fail alone", async () => {
  const asked = [];
  const reader = new home.ServiceStatusReader(async (url) => {
    asked.push(url);
    if (url.includes("github")) throw new Error("offline");
    return PAGE;
  });
  const answer = await reader.read(["github", "claude", "https://evil.example"]);
  assert.deepEqual(answer.map((entry) => [entry.service, entry.state]), [["claude", "down"], ["github", undefined]]);
  assert.deepEqual(asked, ["https://status.claude.com/api/v2/summary.json", "https://www.githubstatus.com/api/v2/summary.json"]);
  await reader.read(["claude"]);
  assert.equal(asked.length, 2);
  assert.deepEqual(await reader.read("claude"), []);
});

test("only the fixed hosts can be asked, and a large answer is refused", async () => {
  const real = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => { calls.push([url, init]); return new Response("x".repeat(600 * 1024)); };
    await assert.rejects(home.fetchJson("https://example.com/"), /not allowed/);
    await assert.rejects(home.fetchJson("http://api.open-meteo.com/"), /not allowed/);
    assert.equal(calls.length, 0);
    await assert.rejects(home.fetchJson("https://api.open-meteo.com/"), /too much/);
    assert.deepEqual([calls[0][1].redirect, calls[0][1].credentials], ["error", "omit"]);
    assert.deepEqual(calls[0][1].headers, { accept: "application/json" });
    globalThis.fetch = async () => new Response("{}", { status: 503 });
    await assert.rejects(home.fetchJson("https://api.open-meteo.com/"), /503/);
    globalThis.fetch = async () => new Response('{"a":1}');
    assert.deepEqual(await home.fetchJson("https://api.open-meteo.com/"), { a: 1 });
  } finally {
    globalThis.fetch = real;
  }
});

const MIN = 60_000;
const T0 = Date.parse("2026-12-20T08:00:00Z");
const reading = (minute, used, extra = {}) => ({
  t: T0 + minute * MIN, provider: "anthropic", account: "a", windowId: "seven_day", label: "7-day",
  used, resetsAt: T0 + 60 * MIN, active: true, ...extra,
});

test("the week shows percent left, breaks at resets and gaps, and stops at the last reading", () => {
  const week = home.buildLimitWeek([
    reading(0, 10), reading(15, 10), reading(30, 10), reading(45, 40), reading(55, 90),
    reading(65, 0, { resetsAt: T0 + 9999 * MIN }), reading(80, 5, { resetsAt: T0 + 9999 * MIN }),
    reading(300, 20, { resetsAt: T0 + 9999 * MIN }),
  ], T0, T0 + 2000 * MIN);
  assert.equal(week.series.length, 1);
  const [{ lines, resets }] = week.series;
  assert.deepEqual(resets, [T0 + 60 * MIN]);
  assert.deepEqual(lines, [
    [[T0, 90], [T0 + 30 * MIN, 90], [T0 + 45 * MIN, 60], [T0 + 55 * MIN, 10]],
    [[T0 + 65 * MIN, 100], [T0 + 80 * MIN, 95]],
    [[T0 + 300 * MIN, 80]],
  ]);
  assert.ok(lines.flat().every(([t]) => t <= T0 + 300 * MIN), "nothing is drawn after the last reading");
});

test("only the account in use counts, with the windows it reports", () => {
  const week = home.buildLimitWeek([
    reading(0, 10, { account: "b", active: false }), reading(1, 30), reading(2, 50, { account: "b", active: false }),
    reading(3, 7, { windowId: "five_hour", label: "5-hour" }),
    reading(4, 66, { provider: "xai", account: null, active: false }),
    reading(-10, 1),
  ], T0, T0 + 60 * MIN);
  assert.deepEqual(week.series.map((entry) => [entry.provider, entry.label, entry.lines.flat().length]), [
    ["anthropic", "7-day", 1], ["anthropic", "5-hour", 1], ["xai", "7-day", 1],
  ]);
  assert.deepEqual(home.buildLimitWeek([], 0, 1).series, []);
});

(async () => {
  await built;
  home = require(outfile);
  let failed = 0;
  for (const [name, run] of tests) {
    try {
      await run();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
  console.log(`${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
