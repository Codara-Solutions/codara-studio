import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DevicePoint } from "@shared/devices";
import { DockablePaneBar } from "../../tabs/dockChromeSlot";
import { copyImageFile } from "../file-preview/copyImage";
import { PhoneIcon } from "../icons";
import PickMenu, { type MenuRow } from "../PickMenu";
import { deviceKey, Finger, shownPoint, toPicture, toShown, Typing } from "./simulatorInput";
import { openDevice, refreshDevices, showPanel, streamAgain, streamStopped, turnOffDevice, useSimulator, type SimulatorState } from "./simulatorStore";
import { DeviceVideo } from "./simulatorVideo";
import "./simulator.css";

// An iPhone simulator or Android emulator beside the chat (DESIGN.md,
// "Simulator panel"). What the device shows is pixels on a canvas, nothing else.

const HERE = navigator.platform.startsWith("Mac") ? "This Mac" : "This PC";
const MACHINE = "machine:";
const NOTE_MS = 2_000;
const ICONS = {
  home: "M3.5 9 10 3.5 16.5 9v7.5h-4.5v-4h-4v4H3.5z",
  rotate: "M15.5 8A6 6 0 1 0 16 11.5M16 4v4h-4",
  picture: "M3 6.5h3l1.5-2h5l1.5 2h3v9.5H3zM12.7 11a2.7 2.7 0 1 1-5.4 0 2.7 2.7 0 0 1 5.4 0Z",
  off: "M10 3v6.5M6 5.8a6 6 0 1 0 8 0",
  down: "m5 7.5 5 5 5-5",
};

function Glyph({ name, size = 17 }: { name: keyof typeof ICONS; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={ICONS[name]} /></svg>;
}

/** The sentence in place of a picture, and the one thing to do about it. */
function emptyText({ list, connecting, device, phase, problem }: SimulatorState): { text: string; action?: "pick" | "again" | "machines" } | null {
  if (connecting) return { text: `Connecting to ${connecting}…` };
  if (phase === "on") return null;
  if (phase === "starting") return { text: `Starting ${device?.name}. This can take half a minute.` };
  if (phase === "stopped") return { text: "The picture stopped.", action: "again" };
  if (phase === "ended") return { text: problem ?? `${device?.name} is no longer running.`, action: "again" };
  if (!list) return { text: "Looking for phones…" };
  if (list.devices.length || list.machines.length) return { text: list.devices.length ? "Pick a phone to see it here." : "Pick a Mac to see its iPhones.", action: "pick" };
  return { text: "An iPhone needs a Mac added under Machines. An Android phone needs Android Studio on this computer.", action: "machines" };
}

async function upright(picture: Uint8Array): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([picture as Uint8Array<ArrayBuffer>]));
  const canvas = new OffscreenCanvas(bitmap.height, bitmap.width);
  const context = canvas.getContext("2d")!;
  context.translate(bitmap.height, 0);
  context.rotate(Math.PI / 2);
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
}

export default function SimulatorPanel({ visible }: { visible: boolean }) {
  const state = useSimulator();
  const { list, device, phase } = state;
  const [picking, setPicking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [screen, setScreen] = useState({ width: 0, height: 0, turned: false });
  const pickRef = useRef<HTMLButtonElement>(null);
  const live = phase === "on";

  useEffect(() => (visible ? showPanel() : undefined), [visible]);
  useEffect(() => { setAsking(false); setScreen({ width: 0, height: 0, turned: false }); }, [device?.id]);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  const say = useCallback((answer: unknown) => { if (typeof answer === "string") setNote(answer); }, []);
  const choose = async (id: string) => {
    setPicking(false);
    if (!id.startsWith(MACHINE)) return openDevice(id);
    await refreshDevices(id.slice(MACHINE.length));
    setPicking(true);
  };
  const again = () => {
    if (phase === "stopped") streamAgain();
    else if (device) void openDevice(device.id);
  };
  const takePicture = () => {
    const size = { w: screen.width, h: screen.height };
    void copyImageFile("", async () => {
      const picture = await window.spark.simulator.screenshot();
      if (typeof picture === "string") throw new Error(picture);
      return screen.turned ? upright(picture) : picture;
    }, size).then(() => setNote("Picture copied"), () => setNote("The picture could not be copied"));
  };
  const turnOff = async (force: boolean) => setAsking(await turnOffDevice(force) === "in-use");

  const rows: MenuRow[] = [
    ...(list?.devices ?? []).map(({ id, name, machine }) => ({ id, label: name, sublabel: machine ?? HERE })),
    ...(list?.machines ?? []).map((machine) => ({ id: MACHINE + machine, label: machine, sublabel: "Connect" })),
  ];
  const empty = emptyText(state);

  return <section className="sim" data-workspace-tool="simulator" aria-label="Simulator">
    <DockablePaneBar style={{ justifyContent: "flex-start" }}>
      <button type="button" ref={pickRef} className="sim-pick" aria-haspopup="listbox" aria-expanded={picking} disabled={!rows.length}
        onClick={() => { if (!picking) void refreshDevices(); setPicking(!picking); }}>
        <PhoneIcon /><span>{device?.name ?? "Choose a phone"}</span><Glyph name="down" size={12} />
      </button>
      {device && <span className="sim-place" data-phase={phase}><i /><span>{device.machine ?? HERE}</span></span>}
    </DockablePaneBar>
    {picking && <PickMenu anchor={pickRef.current} label="Phones" align="start" width={280} rows={rows} selectedId={device?.id}
      onChoose={(id) => void choose(id)} onClose={() => setPicking(false)} />}
    <div className="sim-stage">
      {live && <Phone key={device!.id} visible={visible} platform={device!.platform} screen={screen} setScreen={setScreen} say={say} />}
      {(empty || !screen.width) && <div className="sim-empty" role="status">
        <p>{empty?.text ?? `Waiting for the picture of ${device?.name}…`}</p>
        {phase === "none" && list?.notes.map((line) => <p key={line} className="sim-dim">{line}</p>)}
        {empty?.action === "pick" && <button type="button" className="spark-btn" onClick={() => setPicking(true)}>Choose</button>}
        {empty?.action === "again" && <button type="button" className="spark-btn" onClick={again}>Try again</button>}
        {empty?.action === "machines" && <button type="button" className="spark-btn"
          onClick={() => window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "machines" } }))}>Open Machines</button>}
      </div>}
    </div>
    {live && (asking
      ? <div className="sim-ask" role="alertdialog" aria-label="Turn off">
        <span>An agent is using this phone. Turn it off?</span>
        <button type="button" className="spark-btn" autoFocus onClick={() => setAsking(false)}>Keep it on</button>
        <button type="button" className="spark-btn is-danger" onClick={() => void turnOff(true)}>Turn off</button>
      </div>
      : <div className="sim-foot">
        <div className="sim-bar" role="toolbar" aria-label="Phone">
          <button type="button" title="Home" aria-label="Home" onClick={() => void window.spark.simulator.home().then(say)}><Glyph name="home" /></button>
          <button type="button" title="Rotate" aria-label="Rotate" onClick={() => void window.spark.simulator.rotate().then(say)}><Glyph name="rotate" /></button>
          <button type="button" title="Copy a picture" aria-label="Copy a picture" disabled={!screen.width} onClick={takePicture}><Glyph name="picture" /></button>
          <button type="button" title="Turn off" aria-label="Turn off" onClick={() => void turnOff(false)}><Glyph name="off" /></button>
        </div>
        <span className="sim-note" role="status">{note}</span>
      </div>)}
  </section>;
}

interface Screen { width: number; height: number; turned: boolean }

function Phone({ visible, platform, screen, setScreen, say }: {
  visible: boolean; platform: string; screen: Screen; setScreen: React.Dispatch<React.SetStateAction<Screen>>; say(answer: unknown): void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const turned = useRef(false);
  const [ring, setRing] = useState<{ at: number; from: DevicePoint; to: DevicePoint } | null>(null);
  const [pageShown, setPageShown] = useState(!document.hidden);
  turned.current = screen.turned;

  const [finger] = useState(() => new Finger(
    (phase, at) => void window.spark.simulator.touch(phase, toPicture(at, turned.current)),
    (run) => requestAnimationFrame(run),
  ));
  const [typing] = useState(() => new Typing(async (next) =>
    say(await ("text" in next ? window.spark.simulator.type(next.text) : window.spark.simulator.press(next.key)))));

  useEffect(() => {
    const look = () => setPageShown(!document.hidden);
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);

  const watching = visible && pageShown;
  useEffect(() => {
    if (!watching) return;
    const simulator = window.spark.simulator;
    const turn = (is: boolean) => setScreen((now) => (now.turned === is ? now : { ...now, turned: is }));
    const video = new DeviceVideo(canvas.current!, {
      seen: (frames) => simulator.seen(frames),
      drawn: (width, height) => setScreen((now) => (now.width === width && now.height === height ? now : { ...now, width, height })),
      failed: streamStopped,
    });
    const off = simulator.onEvent((event) => {
      if (event.type === "frame") {
        turn(event.turned);
        video.take(event);
      } else if (event.type === "agent" && event.from && event.to) {
        const [from, to] = [event.from, event.to].map((point) => toShown(point, !!event.turned));
        setRing({ at: performance.now(), from, to });
      }
    });
    void simulator.watch(true);
    return () => {
      finger.up();
      void simulator.watch(false);
      off();
      video.close();
    };
  }, [watching, finger, setScreen]);

  // React's own wheel listener is passive, and the page behind would scroll.
  useLayoutEffect(() => {
    const field = input.current!;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      const box = field.getBoundingClientRect();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      finger.scroll(shownPoint(event, box), { x: event.deltaX * unit / box.width, y: event.deltaY * unit / box.height });
    };
    field.addEventListener("wheel", onWheel, { passive: false });
    return () => field.removeEventListener("wheel", onWheel);
  }, [finger]);

  const point = (event: React.PointerEvent) => shownPoint(event, event.currentTarget.getBoundingClientRect());
  const sendText = (field: HTMLTextAreaElement) => {
    if (field.value) typing.text(field.value);
    field.value = "";
  };
  const { width, height } = screen;
  const ratio = width ? (screen.turned ? height / width : width / height) : 0.46;

  return <div className="sim-phone" data-platform={platform} data-turned={screen.turned || undefined} hidden={!width}
    style={{ "--ratio": ratio, "--short": Math.min(1, 1 / ratio) } as React.CSSProperties}>
    <canvas ref={canvas} aria-hidden />
    <textarea ref={input} aria-label="Phone screen: type and click to use it" autoCapitalize="off" autoCorrect="off" spellCheck={false}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        finger.down(point(event));
      }}
      onPointerMove={(event) => { if (event.buttons & 1) finger.move(point(event)); }}
      onLostPointerCapture={() => finger.up()}
      onMouseDown={(event) => { event.preventDefault(); event.currentTarget.focus({ preventScroll: true }); }}
      onKeyDown={(event) => {
        const key = event.nativeEvent.isComposing ? null : deviceKey(event);
        if (!key) return;
        event.preventDefault();
        typing.key(key, event.repeat);
      }}
      onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) sendText(event.currentTarget); }}
      onCompositionEnd={(event) => sendText(event.currentTarget)} />
    {ring && <span key={ring.at} className="sim-ring" onAnimationEnd={() => setRing(null)}
      style={{ "--x": ring.from.x, "--y": ring.from.y, "--to-x": ring.to.x, "--to-y": ring.to.y } as React.CSSProperties} />}
  </div>;
}
