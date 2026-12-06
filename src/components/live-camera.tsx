"use client";

import {
  Camera,
  CircleCheck,
  ExternalLink,
  ImagePlus,
  Square,
  Upload,
  Video,
} from "lucide-react";
import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import { backend, backendConfigured } from "@/lib/backend";
import type { Repair } from "@/lib/data";
import { useStore } from "@/lib/store";
import { field } from "./ui";

/** What this browser remembers about a repair's camera, so a reload keeps it. */
interface Session {
  /** A live camera: a phone paired by link. */
  cameraId?: string;
  /** Set when this browser is the camera: its publish-only token. */
  pushToken?: string;
  pairUrl?: string;
  pairExpiresAt?: string;
  /** Or a video file, uploaded on a Percia page. `id` is set once it is ready. */
  upload?: {
    url: string;
    createdAt: string;
    id?: string;
    name?: string;
  };
  watchId?: string;
  goal?: string;
  /** Detections already copied into the repair's chat. */
  seen: string[];
}

interface Clarify {
  draftId: string;
  question: string;
  options: { label: string; definition?: string }[];
  /** How many times Percia has asked for this goal (1 = the first question). */
  round?: number;
}

interface Detection {
  id: string;
  at: string;
  reason: string | null;
  confidence: number | null;
  hasKeyframe: boolean;
}

interface WatchState {
  /** An uploaded video has played to its end. */
  fileDone?: boolean;
  status: string;
  pausedReason: string | null;
  judging: { state: string | null; text: string | null; frames?: number | null };
  events: Detection[];
}

type CameraState = "waiting" | "online" | "offline" | "revoked";

const storageKey = (repairId: string) => `kamari:percia:${repairId}`;

function loadSession(repairId: string): Session | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(storageKey(repairId));
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

/** The signed-in user's token: the Percia routes only answer workspace members. */
async function authHeader(): Promise<Record<string, string>> {
  if (!backendConfigured) return {};
  const { data } = await backend().auth.getSession();
  const token = data?.session?.access_token;
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function api<T>(
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ ok: boolean; status: number; data: T; message: string; code: string }> {
  try {
    const res = await fetch(`/api/percia${path}`, {
      method: init?.method ?? "GET",
      headers: {
        ...(await authHeader()),
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return {
      ok: res.ok,
      status: res.status,
      data: data as T,
      message: data?.error?.message ?? "",
      code: data?.error?.code ?? "",
    };
  } catch {
    return { ok: false, status: 0, data: {} as T, message: "Network error.", code: "" };
  }
}

/**
 * Percia read the goal (or the answers to its questions) and found nothing it
 * can watch for. Asking again would only repeat the question.
 */
const NOT_WATCHABLE = [
  "draft_not_ready",
  "draft_refused",
  "draft_closed",
  "draft_too_long",
  "draft_unreadable",
  "goal_not_allowed",
  "unsupported_not_acknowledged",
];
const VIDEO_GONE_TEXT =
  "That video is no longer on Percia: it is removed once a check on it has been stopped. Upload it again to check it.";
const NOT_WATCHABLE_TEXT =
  "Percia can't look for that. It can't describe or explain a video: it reports when it sees one thing you name, such as “a person removes the thermostat cover”. Pick a suggestion or word it that way.";

/** One-tap goals: each is a single thing a camera can see on a repair. */
const GOAL_IDEAS = [
  "A person is using a tool on the equipment",
  "Wires or a connector are disconnected or hanging loose",
  "Burn marks, scorching or melted plastic are visible",
];

const PAUSED: Record<string, string> = {
  no_video: "Paused: the camera sent no video for an hour.",
  needs_billing: "Paused: the Percia account is out of free minutes and credits.",
  spend_cap: "Paused: the Percia monthly spend cap was reached.",
  payment_failed: "Paused: a Percia payment failed.",
  file_done: "Finished: Percia checked the whole video.",
};

/** A detection's picture. Fetched, not linked: the route needs the session token. */
function Keyframe({ watchId, eventId }: { watchId: string; eventId: string }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let url = "";
    let cancelled = false;
    (async () => {
      const res = await fetch(
        `/api/percia/watches/${watchId}/events/${eventId}/keyframe`,
        { headers: await authHeader() },
      ).catch(() => null);
      if (!res?.ok || cancelled) return;
      url = URL.createObjectURL(await res.blob());
      if (cancelled) URL.revokeObjectURL(url);
      else setSrc(url);
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [watchId, eventId]);
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt="What the camera saw"
      className="h-20 w-28 shrink-0 rounded-md bg-zinc-100 object-cover"
    />
  ) : (
    <div className="h-20 w-28 shrink-0 rounded-md bg-zinc-100" />
  );
}

/** Plays a camera's live video over WHEP (WebRTC, video only). */
function LiveVideo({ cameraId }: { cameraId: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const pc = new RTCPeerConnection();
    const fail = () => {
      if (!cancelled) setFailed(true);
    };

    (async () => {
      const live = await api<{ whepUrl: string; token: string }>(
        `/cameras/${cameraId}/live`,
        { method: "POST" },
      );
      if (cancelled) return;
      if (!live.ok) return fail();

      pc.addTransceiver("video", { direction: "recvonly" });
      pc.ontrack = (e) => {
        if (video.current)
          video.current.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") fail();
      };
      await pc.setLocalDescription(await pc.createOffer());
      // WHEP takes one offer: wait for the ICE candidates to be in it.
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const timer = setTimeout(resolve, 2000);
        pc.addEventListener("icegatheringstatechange", () => {
          if (pc.iceGatheringState === "complete") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      if (cancelled) return;
      const res = await fetch(live.data.whepUrl, {
        method: "POST",
        headers: {
          "content-type": "application/sdp",
          authorization: `Bearer ${live.data.token}`,
        },
        body: pc.localDescription?.sdp,
      });
      if (cancelled) return;
      if (!res.ok) return fail();
      await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
    })().catch(fail);

    return () => {
      cancelled = true;
      pc.close();
    };
  }, [cameraId, attempt]);

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-zinc-900">
      <video
        ref={video}
        autoPlay
        muted
        playsInline
        aria-label="Live camera"
        className="size-full object-contain"
      />
      {failed && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-zinc-300">
          <p>The live preview couldn&apos;t start. Percia can still watch.</p>
          <button
            onClick={() => {
              setFailed(false);
              setAttempt((n) => n + 1);
            }}
            className="rounded-md border border-zinc-600 px-2.5 py-1 hover:bg-zinc-800"
          >
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

type PublishState = "starting" | "connecting" | "live" | "failed";

/**
 * This device's own camera, sent live to a Percia push camera from inside the
 * app. The handshake goes through our server; the video goes straight to
 * Percia. Stops when the component unmounts.
 */
function Publisher({ token }: { token: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PublishState>("starting");
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    let wake: { release: () => Promise<void> } | undefined;
    const pc = new RTCPeerConnection();
    const fail = (why: string) => {
      if (cancelled) return;
      setState("failed");
      setMessage(why);
    };

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          // The back camera, where the device has one.
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        });
      } catch {
        return fail("Camera access is blocked. Allow the camera for this site, then try again.");
      }
      if (cancelled) return stream.getTracks().forEach((t) => t.stop());
      if (video.current) video.current.srcObject = stream;
      setState("connecting");

      const transceiver = pc.addTransceiver(stream.getVideoTracks()[0], {
        direction: "sendonly",
        streams: [stream],
      });
      // Percia takes H.264 only. Browsers differ on which list this call wants.
      const isH264 = (c: { mimeType: string }) => c.mimeType.toLowerCase() === "video/h264";
      const lists = [
        RTCRtpSender.getCapabilities?.("video")?.codecs ?? [],
        RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? [],
      ];
      if (!lists.some((l) => l.some(isH264)))
        return fail("This browser can't send the video format Percia needs (H.264).");
      for (const codecs of lists) {
        try {
          transceiver.setCodecPreferences(codecs.filter(isH264));
          break;
        } catch {
          // Try the other list.
        }
      }

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected" && !cancelled) setState("live");
        if (pc.connectionState === "failed") fail("The video connection dropped.");
      };
      await pc.setLocalDescription(await pc.createOffer());
      // One offer, no trickle: wait for the ICE candidates to be in it.
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const timer = setTimeout(resolve, 2000);
        pc.addEventListener("icegatheringstatechange", () => {
          if (pc.iceGatheringState === "complete") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      if (cancelled) return;

      const r = await api<{ sdp: string }>("/push/publish", {
        method: "POST",
        body: { token, sdp: pc.localDescription?.sdp },
      });
      if (cancelled) return;
      if (!r.ok) return fail(r.message || "The camera couldn't connect to Percia.");
      await pc.setRemoteDescription({ type: "answer", sdp: r.data.sdp });

      const ping = () => api("/push/beat", { method: "POST", body: { token } });
      ping();
      beat = setInterval(ping, 20_000);
      // Keep the screen on while filming, where the browser allows it.
      wake = await (
        navigator as Navigator & {
          wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
        }
      ).wakeLock
        ?.request("screen")
        .catch(() => undefined);
    })().catch(() => fail("The camera couldn't start."));

    return () => {
      cancelled = true;
      if (beat) clearInterval(beat);
      wake?.release().catch(() => {});
      pc.close();
      stream?.getTracks().forEach((t) => t.stop());
      api("/push/beat", { method: "POST", body: { token, stopped: true } });
    };
  }, [token, attempt]);

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-zinc-900">
      <video
        ref={video}
        autoPlay
        muted
        playsInline
        aria-label="This device's camera"
        className="size-full object-contain"
      />
      {state !== "failed" && (
        <span className="absolute left-2 top-2 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2 py-0.5 text-[11px] font-medium text-white">
          <span
            className={`size-1.5 rounded-full ${state === "live" ? "bg-red-500" : "animate-pulse bg-zinc-400"}`}
          />
          {state === "live" ? "Live" : state === "connecting" ? "Connecting…" : "Starting camera…"}
        </span>
      )}
      {state === "failed" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-zinc-900/90 p-4 text-center text-xs text-zinc-200">
          <p>{message}</p>
          <button
            onClick={() => {
              setState("starting");
              setAttempt((n) => n + 1);
            }}
            className="rounded-md border border-zinc-600 px-2.5 py-1 hover:bg-zinc-800"
          >
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The technician's phone as a live camera on a repair, or a video they
 * upload. Percia watches it for one thing described in plain words and reports each time it sees
 * it; every detection is also copied into the repair's agent chat.
 */
export function LiveCamera({
  repair,
  actor,
}: {
  repair: Repair;
  /** Name of the technician using the camera. */
  actor: string;
}) {
  const { addMessage, update } = useStore();
  const [session, setSession] = useState<Session | null>(() =>
    loadSession(repair.id),
  );
  const [camera, setCamera] = useState<CameraState>("waiting");
  const [watch, setWatch] = useState<WatchState | null>(null);
  const [qr, setQr] = useState("");
  const [goal, setGoal] = useState("");
  const [clarify, setClarify] = useState<Clarify | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string[]>([]);
  const [expired, setExpired] = useState(false);
  const [uploading, setUploading] = useState(false);
  /** A video being sent from this app's own file picker. */
  const [sending, setSending] = useState<{ name: string; sent: number; total: number } | null>(
    null,
  );
  const videoInput = useRef<HTMLInputElement>(null);

  const save = useCallback(
    (next: Session | null) => {
      setSession(next);
      if (next) localStorage.setItem(storageKey(repair.id), JSON.stringify(next));
      else localStorage.removeItem(storageKey(repair.id));
    },
    [repair.id],
  );

  // The polls below read the newest session without restarting on each change.
  const latest = useRef(session);
  useEffect(() => {
    latest.current = session;
  }, [session]);

  const cameraId = session?.cameraId;
  const watchId = session?.watchId;
  const pairUrl = session?.pairUrl;
  const awaitingUpload =
    session?.upload && !session.upload.id ? session.upload.createdAt : null;

  useEffect(() => {
    if (!pairUrl) return;
    let cancelled = false;
    QRCode.toDataURL(pairUrl, { margin: 1, width: 220 }).then(
      (url) => !cancelled && setQr(url),
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [pairUrl]);

  // Is the paired device sending video?
  useEffect(() => {
    if (!cameraId) return;
    let cancelled = false;
    const check = async () => {
      const r = await api<{ state: CameraState }>(`/cameras/${cameraId}`);
      if (cancelled) return;
      const until = latest.current?.pairExpiresAt;
      setExpired(Boolean(until) && new Date(until!).getTime() < Date.now());
      if (r.ok) setCamera(r.data.state);
      else if (r.status === 404) {
        // The camera was removed elsewhere.
        save(null);
        setWatch(null);
      }
    };
    check();
    const timer = setInterval(check, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [cameraId, save]);

  // Has the technician's video arrived on Percia?
  useEffect(() => {
    if (!awaitingUpload) return;
    let cancelled = false;
    let misses = 0;
    const check = async () => {
      const r = await api<{
        file: { id: string; name: string; status: string; error: string | null } | null;
      }>(`/uploads?after=${encodeURIComponent(awaitingUpload)}`);
      const current = latest.current;
      if (cancelled) return;
      if (!r.ok) {
        // One miss is noise; several in a row means the tab is stuck.
        if (++misses >= 3)
          setError(
            `Can't check on the upload${r.message ? `: ${r.message}` : "."} If you already uploaded the video, reload the page.`,
          );
        return;
      }
      misses = 0;
      if (!r.data.file || !current?.upload) return;
      const file = r.data.file;
      if (file.status === "ready") {
        setUploading(false);
        setError("");
        save({ ...current, upload: { ...current.upload, id: file.id, name: file.name } });
      } else if (file.status === "failed") {
        setUploading(false);
        setError(file.error ?? "Percia couldn't use that video. Try another file.");
      } else setUploading(true);
    };
    check();
    const timer = setInterval(check, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [awaitingUpload, save]);

  // A remembered video may have been removed since (from another tab or device).
  const readyUploadId = session?.upload?.id && !watchId ? session.upload.id : null;
  useEffect(() => {
    if (!readyUploadId) return;
    let cancelled = false;
    api<{ exists: boolean }>(`/uploads/${readyUploadId}`).then((r) => {
      if (cancelled || !r.ok || r.data.exists) return;
      save(null);
      setError(VIDEO_GONE_TEXT);
    });
    return () => {
      cancelled = true;
    };
  }, [readyUploadId, save]);

  // What has the watch spotted?
  useEffect(() => {
    if (!watchId) return;
    let cancelled = false;
    const check = async () => {
      const r = await api<WatchState>(`/watches/${watchId}`);
      if (cancelled || !r.ok) return;
      setWatch(r.data);
      const current = latest.current;
      if (!current) return;
      const fresh = r.data.events.filter((e) => !current.seen.includes(e.id));
      if (!fresh.length) return;
      // Oldest first, so the chat reads in order.
      for (const e of [...fresh].reverse())
        addMessage(repair.id, {
          role: "agent",
          text: `Camera spotted "${current.goal}"${e.reason ? `:\n${e.reason}` : "."}`,
        });
      save({ ...current, seen: [...current.seen, ...fresh.map((e) => e.id)] });
    };
    check();
    const timer = setInterval(check, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [watchId, repair.id, addMessage, save]);

  const start = async () => {
    setBusy(true);
    setError("");
    const r = await api<{ id: string; pairUrl: string; pairExpiresAt: string }>(
      "/cameras",
      { method: "POST", body: { name: `${repair.id} ${repair.device}` } },
    );
    setBusy(false);
    if (!r.ok)
      return setError(
        r.status === 503
          ? "Percia isn't set up on this server yet: PERCIA_API_KEY is missing."
          : r.message || "The camera couldn't be created.",
      );
    setCamera("waiting");
    save({
      cameraId: r.data.id,
      pairUrl: r.data.pairUrl,
      pairExpiresAt: r.data.pairExpiresAt,
      seen: [],
    });
  };

  /** Film with this device, inside the app. */
  const startHere = async () => {
    setBusy(true);
    setError("");
    const r = await api<{ id: string; token: string }>("/push", {
      method: "POST",
      body: { name: `${repair.id} ${repair.device}` },
    });
    setBusy(false);
    if (!r.ok)
      return setError(
        r.status === 503
          ? "Percia isn't set up on this server yet: PERCIA_API_KEY is missing."
          : r.message || "The camera couldn't be created.",
      );
    setCamera("waiting");
    save({ cameraId: r.data.id, pushToken: r.data.token, seen: [] });
  };

  /**
   * Upload a video picked here. Each part Percia wants is sent to this app's
   * server in small pieces, then passed on. Where the server has nowhere to
   * hold the pieces, Percia's own uploader is used instead.
   */
  const uploadVideo = async (file: File) => {
    setError("");
    const begun = await api<{ id: string; partSize: number; parts: number; pieceSize: number }>(
      "/uploads/start",
      { method: "POST", body: { name: file.name, size: file.size } },
    );
    if (!begun.ok) {
      if (begun.code === "no_storage") return startUpload();
      return setError(
        begun.code === "not_configured"
          ? "Percia isn't set up on this server yet: PERCIA_API_KEY is missing."
          : begun.message || "The upload couldn't be started.",
      );
    }
    const { id, partSize, parts, pieceSize } = begun.data;
    const fail = (message: string) => {
      setSending(null);
      setError(message);
      // Best effort: don't leave a half-sent file on Percia.
      void api(`/uploads/${id}`, { method: "DELETE" });
    };

    let sent = 0;
    setSending({ name: file.name, sent, total: file.size });
    const etags: { partNumber: number; etag: string }[] = [];
    for (let part = 1; part <= parts; part++) {
      const whole = file.slice((part - 1) * partSize, part * partSize);
      const pieces = Math.ceil(whole.size / pieceSize);
      for (let piece = 1; piece <= pieces; piece++) {
        const body = whole.slice((piece - 1) * pieceSize, piece * pieceSize);
        let stored = false;
        // One retry: a dropped connection on a phone is common.
        for (let attempt = 0; attempt < 2 && !stored; attempt++) {
          const res = await fetch(
            `/api/percia/uploads/${id}/pieces?part=${part}&piece=${piece}`,
            {
              method: "PUT",
              headers: { ...(await authHeader()), "content-type": "application/octet-stream" },
              body,
            },
          ).catch(() => null);
          stored = Boolean(res?.ok);
        }
        if (!stored) return fail("The upload was interrupted. Check your connection and try again.");
        sent += body.size;
        setSending({ name: file.name, sent, total: file.size });
      }
      const relayed = await api<{ partNumber: number; etag: string }>(`/uploads/${id}/relay`, {
        method: "POST",
        body: { part },
      });
      if (!relayed.ok) return fail(relayed.message || "The video couldn't be passed on to Percia.");
      etags.push({ partNumber: part, etag: relayed.data.etag });
    }

    const done = await api<{ id: string; name: string }>(`/uploads/${id}/complete`, {
      method: "POST",
      body: { parts: etags },
    });
    if (!done.ok) return fail(done.message || "Percia couldn't use that video.");
    setSending(null);
    save({
      upload: {
        url: "",
        createdAt: new Date().toISOString(),
        id: done.data.id,
        name: done.data.name || file.name,
      },
      seen: [],
    });
  };

  const startUpload = async () => {
    setBusy(true);
    setError("");
    const r = await api<{ uploadUrl: string; createdAt: string }>("/uploads/link", {
      method: "POST",
    });
    setBusy(false);
    if (!r.ok)
      return setError(
        r.status === 503
          ? "Percia isn't set up on this server yet: PERCIA_API_KEY is missing."
          : r.message || "The upload couldn't be started.",
      );
    setUploading(false);
    save({ upload: { url: r.data.uploadUrl, createdAt: r.data.createdAt }, seen: [] });
  };

  const createWatch = async (body: { goal?: string; draftId?: string }) => {
    if (!session) return;
    const r = await api<{ id?: string; clarify?: Clarify }>("/watches", {
      method: "POST",
      body: {
        ...(session.cameraId
          ? { cameraId: session.cameraId }
          : { uploadId: session.upload?.id }),
        ...body,
      },
    });
    if (!r.ok) {
      // Back to the goal form: staying on the question would look like nothing happened.
      setClarify(null);
      setAnswer("");
      // Percia no longer has the file this tab remembers: start again from the upload.
      if (session.upload && r.status === 400 && r.code === "invalid_request") {
        save(null);
        return setError(VIDEO_GONE_TEXT);
      }
      return setError(
        NOT_WATCHABLE.includes(r.code)
          ? NOT_WATCHABLE_TEXT
          : r.message || "Percia couldn't start watching.",
      );
    }
    if (r.data.clarify) return setClarify({ ...r.data.clarify, round: 1 });
    setClarify(null);
    setAnswer("");
    save({ ...session, watchId: r.data.id, goal: (body.goal ?? goal).trim(), seen: [] });
  };

  const startWatch = async (text = goal) => {
    setGoal(text);
    setBusy(true);
    setError("");
    await createWatch({ goal: text });
    setBusy(false);
  };

  const sendAnswer = async (text: string) => {
    if (!clarify || !text.trim()) return;
    setBusy(true);
    setError("");
    const r = await api<{ clarify?: Clarify; draftId?: string }>(
      `/drafts/${clarify.draftId}/answer`,
      { method: "POST", body: { text } },
    );
    setAnswer("");
    if (!r.ok) {
      if (NOT_WATCHABLE.includes(r.code)) setClarify(null);
      setError(
        NOT_WATCHABLE.includes(r.code)
          ? NOT_WATCHABLE_TEXT
          : r.message || "Percia couldn't read that answer.",
      );
    } else if (r.data.clarify)
      setClarify({ ...r.data.clarify, round: (clarify.round ?? 1) + 1 });
    else await createWatch({ draftId: r.data.draftId ?? clarify.draftId });
    setBusy(false);
  };

  /** Stop looking for the current thing; the camera stays connected. */
  const stopWatch = async () => {
    if (!session?.watchId) return;
    setBusy(true);
    setError("");
    const r = await api(`/watches/${session.watchId}`, { method: "DELETE" });
    setBusy(false);
    if (!r.ok) return setError(r.message || "The watch couldn't be stopped.");
    setWatch(null);
    // Percia deletes an uploaded file with its last watch: nothing is left.
    if (session.upload) return save(null);
    save({ ...session, watchId: undefined, goal: undefined, seen: [] });
  };

  /** End everything: the watch, then the camera and its recordings. */
  const disconnect = async () => {
    if (!session) return;
    setBusy(true);
    setError("");
    if (session.watchId) {
      const w = await api(`/watches/${session.watchId}`, { method: "DELETE" });
      if (!w.ok) {
        setBusy(false);
        return setError(w.message || "The watch couldn't be stopped.");
      }
    }
    const c = session.cameraId
      ? await api(`/cameras/${session.cameraId}`, { method: "DELETE" })
      : session.upload?.id
        ? await api(`/uploads/${session.upload.id}`, { method: "DELETE" })
        : { ok: true, message: "" };
    setBusy(false);
    if (!c.ok) {
      save({ ...session, watchId: undefined, goal: undefined, seen: [] });
      return setError(c.message || "It couldn't be removed from Percia.");
    }
    setWatch(null);
    setClarify(null);
    save(null);
  };

  const savePhoto = async (e: Detection) => {
    if (!session?.watchId) return;
    const res = await fetch(
      `/api/percia/watches/${session.watchId}/events/${e.id}/keyframe`,
      { headers: await authHeader() },
    ).catch(() => null);
    if (!res?.ok) return setError("That picture is no longer available.");
    const blob = await res.blob();
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    update(repair.id, { images: [...repair.images, url] }, actor);
    setSaved((s) => [...s, e.id]);
  };

  const alert = error && (
    <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">
      {error}
    </p>
  );

  if (!session)
    return (
      <section className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-8 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-orange-50 text-orange-600">
          <Video size={20} />
        </span>
        <p className="max-w-sm text-sm text-zinc-500">
          Film the {repair.device} and tell Percia what to look for. It
          reports each time it sees it.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <button
            onClick={startHere}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
          >
            <Camera size={15} />
            Film with this device
          </button>
          <button
            onClick={start}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-40"
          >
            <Video size={15} />
            Use another device
          </button>
          <button
            onClick={() => videoInput.current?.click()}
            disabled={busy || Boolean(sending)}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-40"
          >
            <Upload size={15} />
            Upload a video
          </button>
          <input
            ref={videoInput}
            type="file"
            accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mp4,.mov,.webm,.mkv"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void uploadVideo(file);
            }}
          />
        </div>
        {sending && (
          <div className="w-full max-w-sm space-y-1.5">
            <div
              role="progressbar"
              aria-label="Uploading the video"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((sending.sent / sending.total) * 100)}
              className="h-2 overflow-hidden rounded-full bg-zinc-200"
            >
              <div
                className="h-full rounded-full bg-zinc-900 transition-[width]"
                style={{ width: `${(sending.sent / sending.total) * 100}%` }}
              />
            </div>
            <p className="truncate text-xs text-zinc-500">
              {sending.sent < sending.total
                ? `Uploading ${sending.name}: ${Math.round((sending.sent / sending.total) * 100)}%. Keep this tab open.`
                : `Checking ${sending.name}…`}
            </p>
          </div>
        )}
        {alert}
      </section>
    );

  const upload = session.upload;
  // Ready to be watched: a camera that has connected, or a file that arrived.
  const paired = upload
    ? Boolean(upload.id)
    : camera === "online" || camera === "offline";

  return (
    <section className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 sm:px-5">
      {upload ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-zinc-200 bg-white p-4 text-center">
          {upload.id ? (
            <>
              <p className="inline-flex items-center gap-1.5 text-sm font-medium text-emerald-700">
                <CircleCheck size={16} />
                Video uploaded
              </p>
              <p className="max-w-full truncate text-xs text-zinc-500">{upload.name}</p>
              {!session.watchId && (
                <p className="text-xs text-zinc-600">
                  Nothing is checked yet: tell Percia what to look for below.
                </p>
              )}
            </>
          ) : (
            <>
              {/* Percia's own uploader, shown here: the file goes from this
                  browser straight to Percia, which this app's server could
                  not relay (hosting caps a request at 6 MB). */}
              <iframe
                src={upload.url}
                title="Upload a video"
                className="h-[26rem] w-full rounded-md border border-zinc-200"
              />
              <p className="max-w-sm text-xs text-zinc-500">
                {uploading
                  ? "Uploading… stay on this tab until it finishes."
                  : "Choose a video above (mp4, mov, webm or mkv, up to 500 MB). It continues here by itself once the upload is done."}
              </p>
              <a
                href={upload.url}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-zinc-500 underline"
              >
                Uploader not showing? Open it in a new tab
              </a>
            </>
          )}
        </div>
      ) : session.pushToken ? (
        <>
          <Publisher key={session.pushToken} token={session.pushToken} />
          {!paired && (
            <p className="text-center text-xs text-zinc-500">
              Waiting for Percia to receive the video…
            </p>
          )}
          {camera === "offline" && (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Percia stopped receiving video. Keep this screen open; it
              reconnects when you tap Try again on the preview.
            </p>
          )}
        </>
      ) : !paired ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-zinc-200 bg-white p-4 text-center">
          {expired ? (
            <p className="text-sm text-zinc-600">
              This pairing link has expired. Disconnect and start again.
            </p>
          ) : (
            <>
              <p className="text-sm font-medium">Scan with the phone to use as the camera</p>
              {qr && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qr} alt="Pairing QR code" className="size-44" />
              )}
              <a
                href={session.pairUrl ?? "#"}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-xs text-zinc-600 underline"
              >
                <ExternalLink size={12} />
                Or use this device&apos;s camera
              </a>
              <p className="max-w-sm text-xs text-zinc-500">
                Allow the camera and press Start on the page that opens, then
                keep that page open and on screen. Waiting for video…
              </p>
            </>
          )}
        </div>
      ) : (
        <>
          {session.cameraId && (
            <LiveVideo
              key={`${session.cameraId}:${camera}`}
              cameraId={session.cameraId}
            />
          )}
          {camera === "offline" && (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
              The camera stopped sending video. Reopen the camera page on the
              phone and keep it on screen.
            </p>
          )}
        </>
      )}

      {alert}

      {paired && !session.watchId && !clarify && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            startWatch();
          }}
          className="space-y-2 rounded-lg border border-zinc-200 bg-white p-3"
        >
          <label htmlFor="percia-goal" className="text-sm font-medium">
            {upload
              ? "What should Percia look for in this video?"
              : "What should Percia look for?"}
          </label>
          <div className="flex flex-wrap gap-2">
            {GOAL_IDEAS.map((idea) => (
              <button
                key={idea}
                type="button"
                disabled={busy}
                onClick={() => startWatch(idea)}
                className="rounded-full border border-zinc-200 bg-white px-3 py-1 text-left text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
              >
                {idea}
              </button>
            ))}
          </div>
          <input
            id="percia-goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            maxLength={500}
            placeholder="A bulging or leaking capacitor is visible on the board"
            className={field}
          />
          <p className="text-xs text-zinc-500">
            {upload
              ? "Pick one above or type your own: one thing that can be seen, in plain words. Percia plays the video once and reports each time it sees it. It can't summarise or explain the video."
              : "Pick one above or type your own: one thing the camera can see, in plain words. The first result usually takes under a minute."}
          </p>
          <button
            type="submit"
            disabled={busy || goal.trim().length < 5}
            className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
          >
            {busy ? "Starting…" : upload ? "Check the video" : "Start watching"}
          </button>
        </form>
      )}

      {clarify && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendAnswer(answer);
          }}
          className="space-y-2 rounded-lg border border-zinc-200 bg-white p-3"
        >
          <p className="text-xs text-zinc-500">
            {(clarify.round ?? 1) > 1
              ? "Percia still needs something more specific: name one thing that can be seen."
              : "Percia needs a bit more detail before it starts."}
          </p>
          <p className="text-sm font-medium">{clarify.question}</p>
          <div className="flex flex-wrap gap-2">
            {clarify.options.map((o, i) => (
              <button
                key={i}
                type="button"
                disabled={busy}
                title={o.definition}
                onClick={() => sendAnswer(String(i + 1))}
                className="rounded-full border border-zinc-200 bg-white px-3 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <input
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder="Or answer in your own words"
              aria-label="Answer Percia's question"
              className={field}
            />
            <button
              type="submit"
              disabled={busy || !answer.trim()}
              className="shrink-0 rounded-md bg-zinc-900 px-3 text-sm text-white hover:bg-zinc-700 disabled:opacity-40"
            >
              Answer
            </button>
          </div>
          <div className="space-y-1.5 border-t border-zinc-100 pt-2">
            <p className="text-xs text-zinc-500">Or look for one of these instead:</p>
            <div className="flex flex-wrap gap-2">
              {GOAL_IDEAS.map((idea) => (
                <button
                  key={idea}
                  type="button"
                  disabled={busy}
                  onClick={() => startWatch(idea)}
                  className="rounded-full border border-zinc-200 bg-white px-3 py-1 text-left text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                >
                  {idea}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setClarify(null);
                setAnswer("");
              }}
              className="text-xs text-zinc-500 underline disabled:opacity-40"
            >
              Start over with a different description
            </button>
          </div>
        </form>
      )}

      {session.watchId && (
        <div className="space-y-2 rounded-lg border border-zinc-200 bg-white p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs text-zinc-500">Looking for</p>
              <p className="text-sm font-medium">{session.goal}</p>
            </div>
            <button
              onClick={stopWatch}
              disabled={busy}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
            >
              <Square size={11} />
              {upload ? "Stop and remove video" : "Stop watching"}
            </button>
          </div>
          <p className="text-xs text-zinc-500">
            {watch
              ? watch.fileDone
                ? `${PAUSED.file_done}${watch.events.length ? "" : " It didn't see what you asked for."}`
                : watch.status === "paused"
                ? (PAUSED[watch.pausedReason ?? ""] ?? "Paused.")
                : (watch.judging.text ??
                  // Silence is easy to mistake for "stuck": say it is working.
                  `Percia is watching${upload ? " the video" : ""}${
                    watch.judging.frames ? ` (${watch.judging.frames} frames checked)` : ""
                  }. ${watch.events.length ? "" : "Nothing spotted yet."}`)
              : "Starting…"}
          </p>
          {watch && watch.events.length > 0 && (
            <ul className="space-y-2 border-t border-zinc-100 pt-2">
              {watch.events.map((e) => (
                <li key={e.id} className="flex gap-3">
                  {e.hasKeyframe && session.watchId && (
                    <Keyframe watchId={session.watchId} eventId={e.id} />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-zinc-500">
                      {new Date(e.at).toLocaleTimeString()}
                      {e.confidence != null &&
                        ` · ${Math.round(e.confidence * 100)}% sure`}
                    </p>
                    <p className="whitespace-pre-wrap text-sm leading-snug text-zinc-800">
                      {e.reason ?? "Spotted."}
                    </p>
                    {e.hasKeyframe &&
                      (saved.includes(e.id) ? (
                        <p className="mt-1 text-xs text-zinc-400">
                          Saved to the repair
                        </p>
                      ) : (
                        <button
                          onClick={() => savePhoto(e)}
                          className="mt-1 inline-flex items-center gap-1 text-xs text-zinc-600 underline"
                        >
                          <ImagePlus size={12} />
                          Save photo to repair
                        </button>
                      ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-zinc-400">
          Percia records the video while it watches. Tell anyone in view.
        </p>
        <button
          onClick={disconnect}
          disabled={busy}
          className="shrink-0 text-xs text-red-600 underline disabled:opacity-40"
        >
          {upload ? "Remove video" : "Disconnect camera"}
        </button>
      </div>
    </section>
  );
}
