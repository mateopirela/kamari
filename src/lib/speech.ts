"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { authHeader } from "./backend";

/**
 * Voice in and out. When the server has an ElevenLabs key, recordings are
 * transcribed and replies are spoken by ElevenLabs. Otherwise the browser's
 * own speech engine is used (Chrome and Safari only).
 */

/* ------------------------------------------------------------------ */
/* Which engine                                                         */
/* ------------------------------------------------------------------ */

let cloudCheck: Promise<boolean> | undefined;

/** Whether ElevenLabs voice is set up on the server. Asked once per page load. */
function cloudVoice(): Promise<boolean> {
  cloudCheck ??= authHeader()
    .then((headers) => fetch("/api/voice", { headers }))
    .then((r) => (r.ok ? r.json() : { configured: false }))
    .then((d: { configured?: boolean }) => Boolean(d.configured))
    .catch(() => false);
  return cloudCheck;
}

/** null while the check is in flight. */
function useCloudVoice() {
  const [cloud, setCloud] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    cloudVoice().then((v) => live && setCloud(v));
    return () => {
      live = false;
    };
  }, []);
  return cloud;
}

const language = () =>
  typeof navigator === "undefined" ? "en-US" : navigator.language || "en-US";

/* ------------------------------------------------------------------ */
/* Browser speech recognition (fallback)                                */
/* ------------------------------------------------------------------ */

interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface RecognitionEvent {
  resultIndex: number;
  results: ArrayLike<RecognitionResult>;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

const canRecord = () =>
  typeof window !== "undefined" &&
  Boolean(navigator.mediaDevices?.getUserMedia) &&
  typeof MediaRecorder !== "undefined";

const MIC_BLOCKED =
  "Microphone access is blocked. Allow it in your browser's site settings.";
const NOTHING_HEARD =
  "Didn't hear anything. Check your microphone and speak a little louder.";
const NO_WORDS = "Heard sound but couldn't make out any words. Try again.";

/* How the recorder decides the speaker has finished. A noisy workshop can
   stay above the threshold, so the stop button always works too. */
const LOUD = 0.03; // RMS level that counts as speech
const PAUSE_MS = 1500; // silence after speech that ends the message
const NO_SPEECH_MS = 8000; // give up if nothing is said
const MAX_MS = 60000;

interface Session {
  stop: () => void;
  abort: () => void;
}

/**
 * Speech to text for one message: `start()` listens until the speaker pauses
 * (or `stop()` is called), then `onFinal` gets what they said.
 */
export function useDictation(onFinal: (text: string) => void) {
  const cloud = useCloudVoice();
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [interim, setInterim] = useState("");
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const session = useRef<Session | null>(null);

  const callback = useRef(onFinal);
  useEffect(() => {
    callback.current = onFinal;
  });

  const deliver = useCallback((text: string) => callback.current(text), []);

  const startBrowser = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    const r = new Ctor();
    r.lang = language();
    r.interimResults = true;
    r.continuous = false;
    let heard = "";
    let failed = false;
    let aborted = false;
    r.onresult = (e) => {
      let live = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i][0].transcript;
        if (e.results[i].isFinal) heard += text;
        else live += text;
      }
      setInterim(heard + live);
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        failed = true;
        setError(MIC_BLOCKED);
      } else if (e.error !== "no-speech" && e.error !== "aborted") {
        failed = true;
        setError("Couldn't hear that. Try again.");
      }
    };
    r.onend = () => {
      session.current = null;
      setListening(false);
      setInterim("");
      if (heard.trim()) deliver(heard.trim());
      else if (!failed && !aborted) setError(NOTHING_HEARD);
    };
    session.current = {
      stop: () => r.stop(),
      abort: () => {
        aborted = true;
        r.abort();
      },
    };
    setListening(true);
    r.start();
  }, [deliver]);

  const startRecording = useCallback(async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError(MIC_BLOCKED);
      return;
    }
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    // Watch the input level to notice when the speaker has finished.
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const began = performance.now();
    let spoke = false;
    let lastLoud = began;
    let aborted = false;
    const end = () => recorder.state !== "inactive" && recorder.stop();

    const watcher = setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += ((s - 128) / 128) ** 2;
      const now = performance.now();
      const rms = Math.sqrt(sum / samples.length);
      setLevel(Math.min(1, rms / (LOUD * 4)));
      if (rms > LOUD) {
        spoke = true;
        lastLoud = now;
      }
      if (
        (spoke && now - lastLoud > PAUSE_MS) ||
        (!spoke && now - began > NO_SPEECH_MS) ||
        now - began > MAX_MS
      )
        end();
    }, 100);

    recorder.onstop = async () => {
      clearInterval(watcher);
      stream.getTracks().forEach((t) => t.stop());
      audio.close();
      session.current = null;
      setListening(false);
      setLevel(0);
      if (aborted) return;
      if (!spoke || chunks.length === 0) return setError(NOTHING_HEARD);

      setTranscribing(true);
      try {
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        const res = await fetch("/api/voice/transcribe", {
          method: "POST",
          headers: { ...(await authHeader()), "content-type": blob.type },
          body: blob,
        });
        if (!res.ok) throw new Error(String(res.status));
        const { text } = (await res.json()) as { text?: string };
        if (text?.trim()) deliver(text.trim());
        else setError(NO_WORDS);
      } catch {
        setError("Couldn't transcribe that. Try again.");
      } finally {
        setTranscribing(false);
      }
    };

    session.current = {
      stop: end,
      abort: () => {
        aborted = true;
        end();
      },
    };
    setListening(true);
    recorder.start();
  }, [deliver]);

  const useCloud = cloud === true && canRecord();

  const start = useCallback(() => {
    if (session.current || transcribing) return;
    stopSpeaking(); // Don't transcribe the app's own voice.
    setError(null);
    if (useCloud) startRecording();
    else startBrowser();
  }, [useCloud, transcribing, startRecording, startBrowser]);

  const stop = useCallback(() => session.current?.stop(), []);

  useEffect(() => () => session.current?.abort(), []);

  return {
    /** True until we know which engine this browser will use. */
    checking: cloud === null,
    /** False while the engine is still being decided, and where neither works. */
    supported: cloud !== null && (useCloud || Boolean(recognitionCtor())),
    listening,
    transcribing,
    /** Live transcript; only the browser engine provides one. */
    interim,
    /** Whether `interim` updates while the speaker is still talking. */
    live: !useCloud,
    /** Microphone input level while recording, 0 to 1 (ElevenLabs engine only). */
    level,
    /** What to show while busy, or null when idle. */
    busyLabel: listening ? "Listening…" : transcribing ? "Transcribing…" : null,
    error,
    start,
    stop,
  };
}

/* ------------------------------------------------------------------ */
/* Speaking                                                             */
/* ------------------------------------------------------------------ */

let playing: HTMLAudioElement | null = null;
let speakSeq = 0;

// Whether a reply is being read (or its audio is being fetched) right now.
let speakingNow = false;
const speakingListeners = new Set<(speaking: boolean) => void>();
function setSpeaking(value: boolean) {
  if (speakingNow === value) return;
  speakingNow = value;
  for (const listener of speakingListeners) listener(value);
}

/** True from the moment a reply starts being read until it ends or is stopped. */
export function useSpeaking() {
  const [speaking, set] = useState(speakingNow);
  useEffect(() => {
    speakingListeners.add(set);
    return () => {
      speakingListeners.delete(set);
    };
  }, []);
  return speaking;
}

export const canSpeak = () => typeof window !== "undefined";

function browserSpeak(text: string, seq: number) {
  if (!("speechSynthesis" in window)) return setSpeaking(false);
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = language();
  utterance.onend = utterance.onerror = () => {
    if (seq === speakSeq) setSpeaking(false);
  };
  window.speechSynthesis.speak(utterance);
}

/** Reads text aloud, replacing anything already being read. */
export async function speak(text: string) {
  if (typeof window === "undefined") return;
  stopSpeaking();
  const seq = ++speakSeq;
  setSpeaking(true);
  // Bullets and quotes read badly; line breaks become pauses.
  const clean = text.replace(/[•"]/g, "").replace(/\n+/g, ". ");

  if (await cloudVoice()) {
    try {
      const res = await fetch("/api/voice/speak", {
        method: "POST",
        headers: { ...(await authHeader()), "content-type": "application/json" },
        body: JSON.stringify({ text: clean }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const url = URL.createObjectURL(await res.blob());
      // Something newer was asked for (or speech was stopped) while this loaded.
      if (seq !== speakSeq) return URL.revokeObjectURL(url);
      const audio = new Audio(url);
      audio.onended = audio.onerror = () => {
        URL.revokeObjectURL(url);
        if (seq === speakSeq) setSpeaking(false);
      };
      playing = audio;
      await audio.play();
      return;
    } catch {
      // Fall through to the browser's voice.
    }
  }
  if (seq === speakSeq) browserSpeak(clean, seq);
}

export function stopSpeaking() {
  if (typeof window === "undefined") return;
  speakSeq++;
  setSpeaking(false);
  playing?.pause();
  playing = null;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
}
