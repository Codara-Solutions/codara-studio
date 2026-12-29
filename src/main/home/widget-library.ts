import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { CUSTOM_WIDGET_ID, isWidgetState, MAX_CUSTOM_WIDGET_NAME, MAX_CUSTOM_WIDGETS, type CustomWidget } from "@shared/home-custom";
import { writeFileAtomic } from "../fs-atomic";
import { assertCodaraOwnedWrite } from "../outside-write-guard";

// The widgets agents made, for every workspace: a record, a page and, once the
// page saved something, its state, all named by the widget's id.

type Part = "json" | "html" | "state";

export class WidgetLibraryError extends Error {}

export function widgetName(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_CUSTOM_WIDGET_NAME).trim() : "";
}

export class WidgetLibrary {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string, private readonly changed: () => void = () => undefined) {}

  private file(id: string, part: Part): string {
    if (!CUSTOM_WIDGET_ID.test(id)) throw new WidgetLibraryError("There is no widget with this id.");
    return join(this.dir, `${id}.${part}`);
  }

  // A deletion must not cross a save, which would bring half a widget back.
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async text(id: string, part: Part): Promise<string | null> {
    try {
      return await fs.readFile(this.file(id, part), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async read(id: string): Promise<CustomWidget | null> {
    if (!CUSTOM_WIDGET_ID.test(id)) return null;
    const raw = await this.text(id, "json");
    try {
      const saved = JSON.parse(raw ?? "null") as Partial<CustomWidget> | null;
      const name = widgetName(saved?.name);
      return name && typeof saved?.updatedAt === "number" ? { id, name, updatedAt: saved.updatedAt } : null;
    } catch {
      return null;
    }
  }

  async list(): Promise<CustomWidget[]> {
    const names = await fs.readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const ids = names.flatMap((name) => (name.endsWith(".json") && CUSTOM_WIDGET_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : []));
    const widgets = (await Promise.all(ids.map((id) => this.read(id)))).filter((widget) => widget !== null);
    return widgets.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  html(id: string): Promise<string | null> { return this.text(id, "html"); }

  htmlPath(id: string): string { return this.file(id, "html"); }

  async state(id: string): Promise<string | null> {
    const saved = await this.text(id, "state");
    return saved !== null && isWidgetState(saved) ? saved : null;
  }

  /** A new widget, or the one with this id changed everywhere it is shown. */
  save(input: { id?: string; name?: string; html: string }): Promise<CustomWidget> {
    return this.serial(async () => {
      const all = await this.list();
      const before = input.id === undefined ? undefined : all.find((widget) => widget.id === input.id);
      if (input.id !== undefined && !before) throw new WidgetLibraryError("There is no widget with this id. Use action list to see them, or leave id out to make a new one.");
      const name = widgetName(input.name) || before?.name;
      if (!name) throw new WidgetLibraryError("name is required for a new widget.");
      const twin = all.find((widget) => widget.id !== before?.id && widget.name.toLowerCase() === name.toLowerCase());
      if (twin) throw new WidgetLibraryError(`There already is a widget named "${twin.name}" (id ${twin.id}). Pass its id to change it, or use another name.`);
      if (!before && all.length >= MAX_CUSTOM_WIDGETS) throw new WidgetLibraryError(`The library is full (${MAX_CUSTOM_WIDGETS} widgets). The user can delete some in the widget library.`);
      const widget: CustomWidget = { id: before?.id ?? `w-${randomBytes(6).toString("hex")}`, name, updatedAt: Math.max(Date.now(), (before?.updatedAt ?? 0) + 1) };
      await fs.mkdir(this.dir, { recursive: true });
      // The record last: until it is there, a new widget is not in the list.
      await writeFileAtomic(this.file(widget.id, "html"), input.html, { mode: 0o600 });
      await writeFileAtomic(this.file(widget.id, "json"), JSON.stringify({ version: 1, ...widget }), { mode: 0o600 });
      this.changed();
      return widget;
    });
  }

  saveState(id: string, state: string): Promise<boolean> {
    return this.serial(async () => {
      if (!isWidgetState(state) || !(await this.read(id))) return false;
      await writeFileAtomic(this.file(id, "state"), state, { mode: 0o600 });
      return true;
    });
  }

  delete(id: string): Promise<void> {
    return this.serial(async () => {
      for (const part of ["json", "html", "state"] as const) {
        const path = this.file(id, part);
        assertCodaraOwnedWrite(path);
        await fs.rm(path, { force: true });
      }
      this.changed();
    });
  }
}
