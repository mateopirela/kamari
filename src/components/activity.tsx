"use client";

import {
  ArrowRightLeft,
  Bot,
  CalendarDays,
  Clock,
  Flag,
  ImagePlus,
  Mic,
  NotebookPen,
  Pencil,
  Plus,
  Square,
  UserCheck,
  UserX,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  formatMinutes,
  timeAgo,
  type ActivityEvent,
  type EventType,
} from "@/lib/data";
import { useDictation } from "@/lib/speech";
import { field, fieldBase } from "./ui";

const ICON: Record<EventType, LucideIcon> = {
  created: Plus,
  assigned: UserCheck,
  unassigned: UserX,
  status: ArrowRightLeft,
  priority: Flag,
  due: CalendarDays,
  issue: Pencil,
  photo: ImagePlus,
  agent: Bot,
  note: NotebookPen,
};

export function Timeline({
  events,
  onOpenRepair,
  empty = "No activity yet.",
}: {
  events: ActivityEvent[];
  /** When set, each entry shows its repair ID as a link. */
  onOpenRepair?: (repairId: string) => void;
  empty?: string;
}) {
  if (events.length === 0)
    return <p className="py-6 text-center text-xs text-zinc-400">{empty}</p>;

  return (
    <ol className="space-y-3">
      {events.map((e) => {
        const Icon = ICON[e.type];
        const isNote = e.type === "note";
        return (
          <li key={e.id} className="flex gap-2.5">
            <span
              className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ${
                isNote ? "bg-orange-50 text-orange-600" : "bg-zinc-100 text-zinc-500"
              }`}
            >
              <Icon size={12} />
            </span>
            <div className="min-w-0 flex-1 text-[13px] leading-snug">
              <p className="text-zinc-600">
                <span className="font-medium text-zinc-900">{e.actor}</span>{" "}
                {isNote ? "added a note" : e.text}
                {e.minutes ? (
                  <span className="ml-1.5 inline-flex items-center gap-1 rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600">
                    <Clock size={10} />
                    {formatMinutes(e.minutes)}
                  </span>
                ) : null}
              </p>
              {isNote && (
                <p className="mt-1 whitespace-pre-wrap rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-zinc-800">
                  {e.text}
                </p>
              )}
              <p className="mt-0.5 text-[11px] text-zinc-400">
                {onOpenRepair && (
                  <>
                    <button
                      onClick={() => onOpenRepair(e.repairId)}
                      className="font-mono text-zinc-500 underline-offset-2 hover:underline"
                    >
                      {e.repairId}
                    </button>
                    {" · "}
                  </>
                )}
                <time
                  dateTime={new Date(e.at).toISOString()}
                  title={new Date(e.at).toLocaleString()}
                >
                  {timeAgo(e.at)}
                </time>
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function NoteComposer({
  onAdd,
  placeholder = "What did you find or do?",
  offerKnowledgeBase = false,
}: {
  onAdd: (text: string, minutes?: number, saveToKnowledgeBase?: boolean) => void;
  placeholder?: string;
  /** Show a checkbox to also save the note as a knowledge-base repair note. */
  offerKnowledgeBase?: boolean;
}) {
  const [text, setText] = useState("");
  const [minutes, setMinutes] = useState("");
  const [toKb, setToKb] = useState(false);
  // Spoken notes are added to the text, so they can be checked before saving.
  const dictation = useDictation((heard) =>
    setText((t) => (t.trim() ? `${t.trim()} ${heard}` : heard)),
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim()) return;
        onAdd(
          text.trim(),
          Number(minutes) > 0 ? Math.round(Number(minutes)) : undefined,
          toKb,
        );
        setText("");
        setMinutes("");
        setToKb(false);
      }}
      className="space-y-2"
    >
      <textarea
        rows={2}
        value={dictation.listening ? `${text} ${dictation.interim}`.trim() : text}
        readOnly={dictation.listening}
        onChange={(e) => setText(e.target.value)}
        placeholder={dictation.busyLabel ?? placeholder}
        aria-label="Work note"
        className={`${field} resize-none`}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <label className="flex items-center gap-1.5 text-xs text-zinc-500">
          <Clock size={13} />
          <input
            type="number"
            min={0}
            max={1440}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            placeholder="0"
            aria-label="Minutes spent"
            className={`${fieldBase} w-16 py-1`}
          />
          min spent
        </label>
        {offerKnowledgeBase && (
          <label className="flex items-center gap-1.5 text-xs text-zinc-500">
            <input
              type="checkbox"
              checked={toKb}
              onChange={(e) => setToKb(e.target.checked)}
            />
            Save to knowledge base
          </label>
        )}
        {dictation.supported && (
          <button
            type="button"
            onClick={dictation.listening ? dictation.stop : dictation.start}
            disabled={dictation.transcribing}
            aria-label={dictation.listening ? "Stop listening" : "Dictate the note"}
            className={`ml-auto flex size-8 shrink-0 items-center justify-center rounded-full text-white ${
              dictation.listening ? "animate-pulse bg-red-600" : "bg-orange-600 hover:bg-orange-500"
            }`}
          >
            {dictation.listening ? <Square size={12} /> : <Mic size={15} />}
          </button>
        )}
        <button
          type="submit"
          disabled={!text.trim() || dictation.listening}
          className={`${dictation.supported ? "" : "ml-auto "}rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-700 disabled:opacity-40`}
        >
          Add note
        </button>
      </div>
    </form>
  );
}

export function totalMinutes(events: ActivityEvent[]) {
  return events.reduce((sum, e) => sum + (e.minutes ?? 0), 0);
}

/** Company-wide feed: the latest events across every repair. */
export function ActivityFeed({
  events,
  onOpenRepair,
}: {
  events: ActivityEvent[];
  onOpenRepair: (repairId: string) => void;
}) {
  const [actor, setActor] = useState("");
  const actors = useMemo(
    () => Array.from(new Set(events.map((e) => e.actor))).sort(),
    [events],
  );
  const visible = events.filter((e) => !actor || e.actor === actor).slice(0, 50);

  return (
    <aside className="flex w-72 shrink-0 flex-col rounded-xl border border-zinc-200 bg-white">
      <header className="flex items-center justify-between gap-2 border-b border-zinc-100 px-4 py-2.5">
        <h2 className="text-sm font-medium text-zinc-900">Activity</h2>
        <select
          value={actor}
          onChange={(e) => setActor(e.target.value)}
          aria-label="Filter activity by person"
          className={`${fieldBase} max-w-36 py-1 text-xs`}
        >
          <option value="">Everyone</option>
          {actors.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </header>
      <div className="flex-1 overflow-y-auto p-4">
        <Timeline events={visible} onOpenRepair={onOpenRepair} />
      </div>
    </aside>
  );
}
