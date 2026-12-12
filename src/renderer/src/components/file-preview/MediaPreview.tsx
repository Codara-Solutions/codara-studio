import { useCallback, useEffect, useRef, useState } from "react";
import { FileTabViewerBar, type FileTabBar } from "../viewer-bar/fileTabBar";
import { formatTime, playerViewMenu, SpeedChip, typeAndSize, volumeRow } from "../viewer-bar/mediaMenus";
import { useViewerMemory } from "../viewerMemory";

// A video or a sound in a file tab: the player's own controls under the
// picture, and the tab's bar above it. The bar says where the player is and
// what the file is, its chip the speed (a click goes back to 1×), and its
// View menu holds the volume, speed, loop, picture in picture and full
// screen. The speed and loop ride on the tab's view record, so they are
// still set when the tab or its workspace is shown again.

interface Props {
  kind: "video" | "audio";
  path: string;
  src: string;
  size: number | null;
  onError: () => void;
  tab: FileTabBar | null;
}

export default function MediaPreview({ kind, path, src, size, onError, tab }: Props) {
  const video = kind === "video";
  const playerRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [time, setTime] = useState({ at: 0, length: 0 });
  const [frame, setFrame] = useState<{ w: number; h: number } | null>(null);
  const memory = useViewerMemory();
  // What the tab keeps: always both, since a save replaces the media record it holds.
  const kept = useRef<{ speed: number; loop: boolean } | null>(null);
  if (!kept.current) {
    const saved = memory?.read()?.media;
    kept.current = { speed: saved?.speed ?? 1, loop: saved?.loop ?? false };
  }
  const keep = useCallback(
    (patch: Partial<{ speed: number; loop: boolean }>) => {
      kept.current = { ...kept.current!, ...patch };
      memory?.save({ media: { ...kept.current } });
    },
    [memory],
  );
  const [rate, setRate] = useState(kept.current.speed);
  const [loop, setLoop] = useState(kept.current.loop);
  const [volume, setVolume] = useState(1);
  const [pip, setPip] = useState(false);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    // A load sets the speed back to the default one: the kept speed is both.
    player.defaultPlaybackRate = kept.current!.speed;
    player.playbackRate = kept.current!.speed;
    const read = () => {
      setTime({ at: player.currentTime, length: Number.isFinite(player.duration) ? player.duration : 0 });
      setRate(player.playbackRate);
      // From the View menu, the chip or the player's own menu alike.
      if (player.playbackRate !== kept.current!.speed) {
        player.defaultPlaybackRate = player.playbackRate;
        keep({ speed: player.playbackRate });
      }
      setVolume(player.muted ? 0 : player.volume);
      if (video && player.videoWidth) setFrame({ w: player.videoWidth, h: player.videoHeight });
    };
    const onPip = () => setPip(document.pictureInPictureElement === player);
    const events = ["loadedmetadata", "durationchange", "timeupdate", "seeked", "ratechange", "volumechange"];
    for (const name of events) player.addEventListener(name, read);
    player.addEventListener("enterpictureinpicture", onPip);
    player.addEventListener("leavepictureinpicture", onPip);
    read();
    return () => {
      for (const name of events) player.removeEventListener(name, read);
      player.removeEventListener("enterpictureinpicture", onPip);
      player.removeEventListener("leavepictureinpicture", onPip);
    };
  }, [src, video, keep]);

  const player = () => playerRef.current;
  const facts = [
    // A stream whose length the file does not say shows only where it is.
    time.length > 0 ? `${formatTime(time.at)} / ${formatTime(time.length)}` : formatTime(time.at),
    video ? (frame ? `${frame.w} × ${frame.h}` : "") : typeAndSize(path, size),
  ]
    .filter(Boolean)
    .join(" · ");
  const canPip = video && typeof document !== "undefined" && document.pictureInPictureEnabled;

  const element = video ? (
    <video
      ref={playerRef}
      key={src}
      src={src}
      controls
      loop={loop}
      onError={onError}
      style={{ maxWidth: "100%", maxHeight: "100%", borderRadius: 4, outline: "none" }}
    />
  ) : (
    <audio ref={playerRef} key={src} src={src} controls loop={loop} onError={onError} style={{ width: "min(480px, 100%)" }} />
  );

  return (
    <>
      {tab && (
        <FileTabViewerBar
          tab={tab}
          left={<span className="viewer-bar__facts">{facts}</span>}
          chip={
            <SpeedChip
              rate={rate}
              onReset={() => {
                const current = player();
                if (!current) return;
                current.playbackRate = 1;
                current.focus({ preventScroll: true });
              }}
            />
          }
          menu={playerViewMenu({
            video,
            tab,
            volume: volumeRow(volume, (next) => {
              const current = player();
              if (!current) return;
              const value = next(current.muted ? 0 : current.volume);
              current.volume = value;
              if (value > 0) current.muted = false;
            }),
            speed: {
              rate,
              set: (next) => {
                const current = player();
                if (current) current.playbackRate = next;
              },
            },
            loop: {
              on: loop,
              toggle: () => {
                setLoop(!loop);
                keep({ loop: !loop });
              },
            },
            pip: canPip
              ? {
                  on: pip,
                  toggle: () => {
                    const current = player();
                    if (!current) return;
                    if (document.pictureInPictureElement === current) void document.exitPictureInPicture().catch(() => {});
                    else void current.requestPictureInPicture().catch(() => {});
                  },
                }
              : null,
          })}
        />
      )}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
        }}
      >
        {element}
      </div>
    </>
  );
}
