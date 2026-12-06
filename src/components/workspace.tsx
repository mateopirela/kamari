"use client";

import {
  ArrowLeft,
  AudioLines,
  BookOpen,
  Bot,
  CalendarDays,
  FileText,
  Images,
  Keyboard,
  MessageSquare,
  Mic,
  NotebookPen,
  Paperclip,
  Search,
  SendHorizontal,
  Square,
  ThumbsDown,
  ThumbsUp,
  Video,
  Volume2,
  VolumeX,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { askAgent, searchKnowledge } from "@/lib/agent";
import {
  DOC_KIND_LABEL,
  STATUS_LABEL,
  dueInfo,
  formatMinutes,
  type KnowledgeDoc,
  type Repair,
  type Status,
} from "@/lib/data";
import {
  canSpeak,
  speak,
  stopSpeaking,
  useDictation,
  useSpeaking,
} from "@/lib/speech";
import { useStore } from "@/lib/store";
import { NoteComposer, Timeline, totalMinutes } from "./activity";
import { LiveCamera } from "./live-camera";
import {
  Avatar,
  ImageDropzone,
  PriorityBadge,
  field,
  fieldBase,
  readImages,
} from "./ui";

const SUGGESTIONS = [
  "What are the likely causes?",
  "Find the service manual",
  "Has anyone fixed this before?",
];

const KIND_ICON = {
  manual: BookOpen,
  schematic: FileText,
  repair_note: NotebookPen,
};

type Tab = "agent" | "camera" | "log" | "knowledge";

function AgentChat({
  repair,
  actor,
  onOpenSource,
}: {
  repair: Repair;
  /** Name of the technician using the chat. */
  actor: string;
  onOpenSource: (doc: KnowledgeDoc) => void;
}) {
  const { chats, docs, addMessage, rateTurn, update } = useStore();
  const messages = chats[repair.id] ?? [];
  const [draft, setDraft] = useState("");
  const [attached, setAttached] = useState<string[]>([]);
  const [thinking, setThinking] = useState(false);
  // Replies to spoken questions are read back, unless the technician mutes them.
  const [readAloud, setReadAloud] = useState(
    () => localStorage.getItem("kamari:read-aloud") !== "off",
  );
  // Talking is the default; typing is the alternative the technician can switch to.
  const [mode, setMode] = useState<"voice" | "text">(() =>
    localStorage.getItem("kamari:talk-mode") === "text" ? "text" : "voice",
  );
  const switchMode = (next: "voice" | "text") => {
    setMode(next);
    localStorage.setItem("kamari:talk-mode", next);
    if (next === "text") stopSpeaking();
  };
  const speaking = useSpeaking();
  const end = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => stopSpeaking, []);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length, thinking]);

  const attach = async (files: Iterable<File>) => {
    const urls = await readImages(files);
    if (urls.length) setAttached((a) => [...a, ...urls]);
  };

  const send = async (text: string, images: string[] = [], spoken = false) => {
    const question = text.trim();
    if ((!question && images.length === 0) || thinking) return;
    setDraft("");
    setAttached([]);
    addMessage(
      repair.id,
      { role: "user", text: question, ...(images.length ? { images } : {}) },
      actor,
    );
    // Photos sent to the agent become part of the repair's record.
    if (images.length)
      update(repair.id, { images: [...repair.images, ...images] }, actor);
    setThinking(true);
    try {
      const reply = await askAgent({
        repair,
        question,
        images,
        history: messages,
        docs,
      });
      addMessage(repair.id, {
        role: "agent",
        text: reply.text,
        sources: reply.sources,
        ...(reply.turnId ? { turnId: reply.turnId } : {}),
      });
      // In voice mode every reply is spoken; in text mode only replies to spoken questions.
      if (mode === "voice" || (spoken && readAloud)) speak(reply.text);
    } catch {
      addMessage(repair.id, {
        role: "agent",
        text: "The agent couldn't be reached. Try again.",
      });
    } finally {
      setThinking(false);
    }
  };

  // Speaking sends the message as soon as the technician pauses.
  const dictation = useDictation((text) => send(text, attached, true));

  const photoPicker = (
    <input
      ref={fileInput}
      type="file"
      accept="image/*"
      multiple
      hidden
      onChange={(e) => {
        if (e.target.files) attach(e.target.files);
        e.target.value = "";
      }}
    />
  );

  // The whole conversation, shown in both modes so earlier answers stay reachable.
  const thread = (
    <>
        {messages.map((m) => {
          const mine = m.role === "user";
          const sources = (m.sources ?? [])
            .map((id) => docs.find((d) => d.id === id))
            .filter((d): d is KnowledgeDoc => Boolean(d));
          return (
            <div
              key={m.id}
              className={`flex flex-col gap-1.5 ${mine ? "items-end" : "items-start"}`}
            >
              {m.images && m.images.length > 0 && (
                <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
                  {m.images.map((src, i) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={i}
                      src={src}
                      alt={`Attached photo ${i + 1}`}
                      className="size-28 rounded-xl object-cover"
                    />
                  ))}
                </div>
              )}
              {m.text && (
                <p
                  className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm leading-relaxed ${
                    mine
                      ? "bg-zinc-900 text-white"
                      : "border border-zinc-200 bg-white text-zinc-800"
                  }`}
                >
                  {m.text}
                </p>
              )}
              {sources.length > 0 && (
                <div className="flex max-w-[85%] flex-wrap gap-1.5">
                  {sources.map((d) => {
                    const Icon = KIND_ICON[d.kind];
                    return (
                      <button
                        key={d.id}
                        onClick={() => onOpenSource(d)}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50"
                      >
                        <Icon size={12} className="shrink-0 text-zinc-400" />
                        <span className="truncate">{d.title}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {m.turnId && (
                <div className="flex gap-1">
                  {([1, -1] as const).map((value) => {
                    const Icon = value === 1 ? ThumbsUp : ThumbsDown;
                    const on = m.rating === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        aria-label={value === 1 ? "Helpful" : "Not helpful"}
                        aria-pressed={on}
                        onClick={() => rateTurn(m.turnId!, on ? null : value)}
                        className={`rounded-md p-1.5 hover:bg-zinc-100 ${
                          on ? "text-zinc-900" : "text-zinc-400"
                        }`}
                      >
                        <Icon size={14} fill={on ? "currentColor" : "none"} />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {thinking && <p className="text-xs text-zinc-400">Agent is thinking…</p>}
        <div ref={end} />
    </>
  );

  /* ---------------- Voice: an orb you talk to ---------------- */
  if (mode === "voice" && (dictation.supported || dictation.checking)) {
    const phase = dictation.listening
      ? "listening"
      : dictation.transcribing || thinking
        ? "thinking"
        : speaking
          ? "speaking"
          : "idle";
    // Once there is a conversation it takes the room and the orb shrinks.
    const compact = messages.length > 0;
    const status = dictation.error
      ? dictation.error
      : {
          idle: "Tap to talk",
          listening: "Listening… tap when you're done",
          thinking: dictation.transcribing ? "Writing down what you said…" : "Thinking…",
          speaking: "Tap to stop",
        }[phase];
    const tap = () => {
      if (phase === "listening") dictation.stop();
      else if (phase === "speaking") stopSpeaking();
      else if (phase === "idle") dictation.start();
    };

    return (
      <section className="flex min-h-0 flex-1 flex-col">
        {compact && (
          <div
            aria-label="Conversation"
            className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 sm:px-5"
          >
            {thread}
          </div>
        )}
        <div
          className={`flex flex-col items-center px-6 ${
            compact
              ? "shrink-0 gap-2 border-t border-zinc-200 py-3"
              : "min-h-0 flex-1 justify-center gap-6 overflow-y-auto py-6"
          }`}
        >
          <button
            onClick={tap}
            disabled={phase === "thinking" || dictation.checking}
            aria-label={
              phase === "listening"
                ? "Stop listening"
                : phase === "speaking"
                  ? "Stop the reply"
                  : "Talk to the agent"
            }
            className={`relative flex shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-4 focus-visible:ring-orange-200 disabled:cursor-default ${
              compact ? "size-20" : "size-44 sm:size-52"
            }`}
          >
            {phase === "listening" && (
              <>
                <span className="absolute inset-0 animate-ping rounded-full bg-orange-400/25" />
                <span className="absolute inset-2 animate-pulse rounded-full bg-orange-400/20" />
              </>
            )}
            <span
              className={`absolute ${compact ? "inset-2" : "inset-4"} rounded-full bg-[radial-gradient(circle_at_30%_28%,#fed7aa,#f97316_45%,#c2410c_80%)] shadow-[0_0_70px_rgba(234,88,12,0.45)] transition-all duration-500 ${
                {
                  idle: "animate-[pulse_4s_ease-in-out_infinite]",
                  listening: "scale-105",
                  thinking: "scale-90 opacity-60",
                  speaking: "scale-110 animate-[pulse_0.9s_ease-in-out_infinite]",
                }[phase]
              }`}
            />
            {phase === "thinking" && (
              <span className="absolute inset-1 animate-spin rounded-full border-2 border-orange-200 border-t-orange-600" />
            )}
            <span className="relative text-white">
              {phase === "listening" ? (
                <Square size={compact ? 18 : 30} />
              ) : phase === "speaking" ? (
                <Volume2 size={compact ? 22 : 36} />
              ) : phase === "idle" ? (
                <Mic size={compact ? 24 : 38} />
              ) : null}
            </span>
          </button>

          <p
            role="status"
            className={`text-center text-sm ${dictation.error ? "text-red-600" : "text-zinc-500"}`}
          >
            {status}
          </p>

          {/* What the agent hears, so a bad microphone or transcription shows. */}
          {phase === "listening" && !dictation.live && (
            <div className="flex w-full max-w-xs flex-col items-center gap-1.5">
              <div
                role="meter"
                aria-label="Microphone level"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(dictation.level * 100)}
                className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200"
              >
                <div
                  className="h-full rounded-full bg-orange-500 transition-[width] duration-100"
                  style={{ width: `${Math.round(dictation.level * 100)}%` }}
                />
              </div>
              <p className="text-xs text-zinc-400">
                The bar moves when the microphone picks you up. Your words show when you stop.
              </p>
            </div>
          )}
          {(dictation.transcribing || (phase === "listening" && dictation.live)) && (
            <div
              aria-live="polite"
              className="w-full max-w-md rounded-lg border border-zinc-200 bg-white px-3 py-2"
            >
              <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-400">
                {phase === "listening" ? "Hearing" : "Heard"}
              </p>
              <p className="mt-0.5 max-h-24 overflow-y-auto text-sm leading-relaxed text-zinc-900">
                {phase === "listening" ? dictation.interim || "…" : "Transcribing…"}
              </p>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-zinc-200 bg-white p-3">
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            aria-label="Add photos to your next message"
            title="Add photos to your next message"
            className="rounded-md border border-zinc-200 p-2.5 text-zinc-600 hover:bg-zinc-50"
          >
            <Paperclip size={16} />
          </button>
          {photoPicker}
          <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto">
            {attached.map((src, i) => (
              <div key={i} className="relative shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={src}
                  alt={`Photo to send ${i + 1}`}
                  className="size-10 rounded-md object-cover"
                />
                <button
                  type="button"
                  aria-label={`Remove photo ${i + 1}`}
                  onClick={() => setAttached((a) => a.filter((_, j) => j !== i))}
                  className="absolute -right-1.5 -top-1.5 rounded-full bg-zinc-900 p-0.5 text-white"
                >
                  <X size={10} />
                </button>
              </div>
            ))}
            {attached.length > 0 && (
              <span className="self-center whitespace-nowrap text-xs text-zinc-500">
                Sent with what you say next
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => switchMode("text")}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 px-2.5 py-2 text-xs font-medium text-zinc-600 hover:bg-zinc-50"
          >
            <Keyboard size={14} />
            Type instead
          </button>
        </div>
      </section>
    );
  }

  /* ---------------- Text: the written conversation ---------------- */
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4 sm:px-5">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-3 py-6 text-center">
            <span className="flex size-10 items-center justify-center rounded-full bg-orange-50 text-orange-600">
              <Bot size={20} />
            </span>
            <p className="max-w-xs text-sm text-zinc-500">
              {dictation.supported
                ? "Tap the microphone and say what you're seeing, or send a photo."
                : "Ask about this job or send a photo of what you're seeing."}
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="rounded-full border border-zinc-200 bg-white px-3 py-1 text-xs text-zinc-700 hover:bg-zinc-50"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {thread}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(draft, attached);
        }}
        className="border-t border-zinc-200 bg-white p-3"
      >
        {attached.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {attached.map((src, i) => (
              <div key={i} className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={src}
                  alt={`Photo to send ${i + 1}`}
                  className="size-14 rounded-lg object-cover"
                />
                <button
                  type="button"
                  aria-label={`Remove photo ${i + 1}`}
                  onClick={() => setAttached((a) => a.filter((_, j) => j !== i))}
                  className="absolute -right-1.5 -top-1.5 rounded-full bg-zinc-900 p-0.5 text-white"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          {dictation.supported && (
            <button
              type="button"
              onClick={() => switchMode("voice")}
              aria-label="Switch to voice"
              title="Switch to voice"
              className="rounded-md border border-zinc-200 px-2.5 text-orange-600 hover:bg-orange-50"
            >
              <AudioLines size={16} />
            </button>
          )}
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            aria-label="Attach photos"
            title="Attach photos"
            className="rounded-md border border-zinc-200 px-2.5 text-zinc-600 hover:bg-zinc-50"
          >
            <Paperclip size={16} />
          </button>
          {photoPicker}
          <input
            value={dictation.listening ? dictation.interim : draft}
            readOnly={dictation.listening}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                attach(e.clipboardData.files);
              }
            }}
            placeholder={dictation.busyLabel ?? `Ask about ${repair.id}…`}
            aria-label="Message the repair agent"
            className={`${field} min-w-0`}
          />
          {canSpeak() && dictation.supported && (
            <button
              type="button"
              onClick={() => {
                const next = !readAloud;
                setReadAloud(next);
                localStorage.setItem("kamari:read-aloud", next ? "on" : "off");
                if (!next) stopSpeaking();
              }}
              aria-pressed={readAloud}
              aria-label="Read replies aloud"
              title={readAloud ? "Replies are read aloud" : "Replies are silent"}
              className="rounded-md border border-zinc-200 px-2.5 text-zinc-600 hover:bg-zinc-50"
            >
              {readAloud ? <Volume2 size={16} /> : <VolumeX size={16} />}
            </button>
          )}
          {dictation.supported && (
            <button
              type="button"
              onClick={dictation.listening ? dictation.stop : dictation.start}
              disabled={thinking || dictation.transcribing}
              aria-label={dictation.listening ? "Stop listening" : "Speak to the agent"}
              className={`flex size-10 shrink-0 items-center justify-center rounded-full text-white disabled:opacity-40 ${
                dictation.listening
                  ? "animate-pulse bg-red-600"
                  : "bg-orange-600 hover:bg-orange-500"
              }`}
            >
              {dictation.listening ? <Square size={15} /> : <Mic size={18} />}
            </button>
          )}
          <button
            type="submit"
            disabled={(!draft.trim() && attached.length === 0) || thinking}
            aria-label="Send"
            className="rounded-md bg-zinc-900 px-3 text-white hover:bg-zinc-700 disabled:opacity-40"
          >
            <SendHorizontal size={16} />
          </button>
        </div>
        {dictation.error && (
          <p role="alert" className="mt-2 text-xs text-red-600">
            {dictation.error}
          </p>
        )}
      </form>
    </section>
  );
}

function DocCard({ doc }: { doc: KnowledgeDoc }) {
  const { openDoc } = useStore();
  const Icon = KIND_ICON[doc.kind];
  return (
    <li className="rounded-lg border border-zinc-200 bg-white p-3">
      <div className="flex items-start gap-2.5">
        <Icon size={15} className="mt-0.5 shrink-0 text-zinc-400" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium leading-snug">{doc.title}</p>
          <p className="mt-0.5 text-xs text-zinc-500">
            {DOC_KIND_LABEL[doc.kind]} · {doc.category} · {doc.source}
          </p>
          {doc.content ? (
            <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700">
              {doc.content}
            </p>
          ) : doc.fileName ? (
            <button
              onClick={() => openDoc(doc.id)}
              className="mt-2 text-xs font-medium text-zinc-700 underline-offset-2 hover:underline"
            >
              Open file{doc.pageCount ? ` (${doc.pageCount} pages)` : ""}
            </button>
          ) : (
            <p className="mt-2 text-xs text-zinc-400">
              Only the title is on file; the document itself isn&apos;t stored
              yet.
            </p>
          )}
        </div>
      </div>
    </li>
  );
}

function KnowledgePanel({
  repair,
  query,
  onQuery,
}: {
  repair: Repair;
  query: string;
  onQuery: (q: string) => void;
}) {
  const { docs } = useStore();
  const q = query.trim().toLowerCase();
  const results = useMemo(
    () =>
      q
        ? docs.filter((d) =>
            [d.title, d.category, d.source, d.content ?? ""].some((s) =>
              s.toLowerCase().includes(q),
            ),
          )
        : searchKnowledge(docs, repair, "", 6),
    [docs, repair, q],
  );

  return (
    <section className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 sm:px-5">
      <div className="relative">
        <Search
          size={15}
          className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
        />
        <input
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Search manuals, schematics and repair notes…"
          aria-label="Search the knowledge base"
          className={`${field} pl-8`}
        />
      </div>
      <p className="text-xs text-zinc-500">
        {q
          ? `${results.length} result${results.length === 1 ? "" : "s"} across the knowledge base`
          : `Suggested for this ${repair.category.toLowerCase()} repair`}
      </p>
      {results.length > 0 ? (
        <ul className="space-y-2">
          {results.map((d) => (
            <DocCard key={d.id} doc={d} />
          ))}
        </ul>
      ) : (
        <p className="py-8 text-center text-sm text-zinc-400">
          {q
            ? "Nothing matches that search."
            : "Nothing in the knowledge base for this kind of equipment yet."}
        </p>
      )}
    </section>
  );
}

function RepairTile({ repair, onOpen }: { repair: Repair; onOpen: () => void }) {
  const due = dueInfo(repair.dueDate);
  const done = repair.status === "done";
  return (
    <button
      onClick={onOpen}
      className={`flex flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white text-left transition hover:border-zinc-300 hover:shadow-sm ${
        done ? "opacity-60" : ""
      }`}
    >
      {repair.images[0] ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={repair.images[0]} alt="" className="h-28 w-full object-cover" />
      ) : (
        <div className="flex h-28 w-full items-center justify-center bg-zinc-100 text-zinc-300">
          <Images size={28} />
        </div>
      )}
      <div className="flex flex-1 flex-col p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-[11px] text-zinc-400">{repair.id}</span>
          <PriorityBadge priority={repair.priority} />
        </div>
        <h2 className="mt-1.5 text-[15px] font-semibold leading-snug">
          {repair.device}
        </h2>
        <p className="mt-0.5 text-xs text-zinc-500">{repair.customer}</p>
        <p className="mt-2 line-clamp-2 flex-1 text-sm leading-relaxed text-zinc-600">
          {repair.issue}
        </p>
        <div className="mt-3 flex items-center justify-between gap-2 border-t border-zinc-100 pt-2.5 text-xs">
          <span className="font-medium text-zinc-700">
            {STATUS_LABEL[repair.status]}
          </span>
          {!done && (
            <span
              className={`inline-flex items-center gap-1 ${
                due.overdue ? "font-medium text-red-600" : "text-zinc-500"
              }`}
            >
              <CalendarDays size={12} />
              {due.text}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

const TABS: [Tab, string, LucideIcon][] = [
  ["agent", "Talk", MessageSquare],
  ["camera", "Camera", Video],
  ["log", "Notes", NotebookPen],
  ["knowledge", "Manuals", BookOpen],
];

export function Workspace({
  techId,
  mode,
}: {
  techId: string;
  /** "owner": the owner looking in. "technician": the technician's own view. */
  mode: "owner" | "technician";
}) {
  const { technicians, repairs, events, update, addNote, addDoc } = useStore();
  const router = useRouter();
  const pathname = usePathname();
  const repairId = useSearchParams().get("repair");
  const [tab, setTab] = useState<Tab>("agent");
  const [kbQuery, setKbQuery] = useState("");

  const tech = technicians.find((t) => t.id === techId);
  const back = mode === "owner" ? "/technicians" : "/tech";
  if (!tech)
    return (
      <p className="text-sm text-zinc-500">
        Technician not found.{" "}
        <Link href={back} className="underline">
          Go back
        </Link>
      </p>
    );

  const mine = repairs.filter((r) => r.technicianId === tech.id);
  const active = mine.filter((r) => r.status !== "done");
  const done = mine.filter((r) => r.status === "done");
  const selected = mine.find((r) => r.id === repairId);

  // The open repair lives in the URL, so the phone's back button returns to the grid.
  const open = (id: string) => {
    setTab("agent");
    setKbQuery("");
    router.push(`${pathname}?repair=${encodeURIComponent(id)}`);
  };

  /* ---------------------------------------------------------------- */
  /* Home: every repair assigned to this technician                    */
  /* ---------------------------------------------------------------- */
  if (!selected)
    return (
      <>
        <header className="flex items-center gap-3">
          {mode === "owner" && (
            <Link
              href={back}
              aria-label="Back to technicians"
              className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100"
            >
              <ArrowLeft size={18} />
            </Link>
          )}
          <Avatar tech={tech} size={36} />
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              {mode === "owner" ? `${tech.name}'s repairs` : "My repairs"}
            </h1>
            <p className="text-sm text-zinc-500">
              {mode === "owner" ? tech.role : tech.name} · {active.length} active
            </p>
          </div>
        </header>

        {mine.length === 0 ? (
          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-300 p-8 text-center text-sm text-zinc-400">
            {mode === "owner"
              ? `Nothing is assigned to ${tech.name} yet.`
              : "No repairs assigned to you yet."}
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {active.map((r) => (
                <RepairTile key={r.id} repair={r} onOpen={() => open(r.id)} />
              ))}
            </div>
            {done.length > 0 && (
              <section>
                <h2 className="mb-2 text-xs font-medium text-zinc-500">
                  Done ({done.length})
                </h2>
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                  {done.map((r) => (
                    <RepairTile key={r.id} repair={r} onOpen={() => open(r.id)} />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </>
    );

  /* ---------------------------------------------------------------- */
  /* One repair: talk to the agent, show it on camera, log the work    */
  /* ---------------------------------------------------------------- */
  const history = events.filter((e) => e.repairId === selected.id);
  const logged = totalMinutes(history);
  // On wide screens the camera sits beside the conversation, so it has no tab.
  const panel = tab === "camera" ? "hidden lg:flex" : "flex";

  return (
    <>
      <header className="flex items-start gap-2">
        <button
          onClick={() => router.push(pathname)}
          aria-label="Back to repairs"
          className="mt-0.5 rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold leading-snug tracking-tight">
              {selected.device}
            </h1>
            <PriorityBadge priority={selected.priority} />
          </div>
          <p className="text-sm text-zinc-500">
            {selected.id} · {selected.customer} · {selected.category}
          </p>
        </div>
        <select
          aria-label="Status"
          className={fieldBase}
          value={selected.status}
          onChange={(e) =>
            update(selected.id, { status: e.target.value as Status }, tech.name)
          }
        >
          {Object.entries(STATUS_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </header>

      <section className="rounded-xl border border-zinc-200 bg-white px-4 py-3">
        <p className="text-sm leading-relaxed text-zinc-700">{selected.issue}</p>
        <div className="mt-3 flex gap-2 overflow-x-auto">
          {selected.images.map((src, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={i}
              src={src}
              alt={`Photo ${i + 1}`}
              className="size-16 shrink-0 rounded-lg object-cover"
            />
          ))}
          <div className="size-16 shrink-0">
            <ImageDropzone
              compact
              onImages={(urls) =>
                update(
                  selected.id,
                  { images: [...selected.images, ...urls] },
                  tech.name,
                )
              }
            />
          </div>
        </div>
      </section>

      <div className="flex min-h-[30rem] flex-1 flex-col gap-4 lg:flex-row">
        <div
          className={`${panel} min-h-[30rem] min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50 lg:min-h-0`}
        >
          <Tabs tab={tab} onTab={setTab} logged={logged} className="hidden lg:flex" wide />
          <Tabs tab={tab} onTab={setTab} logged={logged} className="flex lg:hidden" />
          {(tab === "agent" || tab === "camera") && (
            <AgentChat
              key={selected.id}
              repair={selected}
              actor={tech.name}
              onOpenSource={(doc) => {
                setKbQuery(doc.title);
                setTab("knowledge");
              }}
            />
          )}
          {tab === "knowledge" && (
            <KnowledgePanel repair={selected} query={kbQuery} onQuery={setKbQuery} />
          )}
          {tab === "log" && (
            <section className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
              <div className="rounded-lg border border-zinc-200 bg-white p-3">
                <NoteComposer
                  key={selected.id}
                  offerKnowledgeBase
                  onAdd={(text, minutes, saveToKb) => {
                    addNote(selected.id, text, minutes, tech.name);
                    if (saveToKb)
                      addDoc({
                        title: `${selected.device}: ${text.length > 60 ? `${text.slice(0, 60)}…` : text}`,
                        kind: "repair_note",
                        category: selected.category,
                        source: tech.name,
                        content: text,
                      });
                  }}
                />
              </div>
              <Timeline events={history} />
            </section>
          )}
        </div>

        {/* One camera instance: a tab on phones, a side panel on wide screens. */}
        <div
          className={`${tab === "camera" ? "flex" : "hidden lg:flex"} min-h-[30rem] min-w-0 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50 lg:min-h-0 lg:w-[26rem] lg:shrink-0`}
        >
          <Tabs tab={tab} onTab={setTab} logged={logged} className="flex lg:hidden" />
          <h2 className="hidden items-center gap-2 border-b border-zinc-200 bg-white px-4 py-2.5 text-sm font-medium lg:flex">
            <Video size={15} className="text-zinc-400" />
            Camera
          </h2>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <LiveCamera key={selected.id} repair={selected} actor={tech.name} />
          </div>
        </div>
      </div>
    </>
  );
}

function Tabs({
  tab,
  onTab,
  logged,
  className,
  wide = false,
}: {
  tab: Tab;
  onTab: (t: Tab) => void;
  logged: number;
  className: string;
  /** Wide screens show the camera beside the panel, so it gets no tab. */
  wide?: boolean;
}) {
  const shown = wide ? TABS.filter(([key]) => key !== "camera") : TABS;
  // With the camera always visible, "camera" falls back to the conversation.
  const current = wide && tab === "camera" ? "agent" : tab;
  return (
    <div
      className={`${className} shrink-0 items-center gap-1 overflow-x-auto border-b border-zinc-200 bg-white px-2 py-1.5`}
    >
      {shown.map(([key, label, Icon]) => (
        <button
          key={key}
          onClick={() => onTab(key)}
          aria-pressed={current === key}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
            current === key ? "bg-zinc-900 text-white" : "text-zinc-500"
          }`}
        >
          <Icon size={14} />
          {label}
        </button>
      ))}
      {logged > 0 && (
        <span className="ml-auto shrink-0 pl-2 text-xs text-zinc-500">
          {formatMinutes(logged)} logged
        </span>
      )}
    </div>
  );
}
