"use client";

import { ArrowLeft, Bot, SendHorizontal } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { NoteComposer, Timeline, totalMinutes } from "@/components/activity";
import { Avatar, ImageDropzone, PriorityBadge, field, fieldBase } from "@/components/ui";
import { askAgent } from "@/lib/agent";
import {
  STATUS_LABEL,
  dueInfo,
  formatMinutes,
  type Repair,
  type Status,
} from "@/lib/data";
import { useStore } from "@/lib/store";

const SUGGESTIONS = [
  "What are the likely causes?",
  "Find the service manual",
  "Which parts might I need?",
];

function AgentChat({ repair }: { repair: Repair }) {
  const { chats, addMessage } = useStore();
  const messages = chats[repair.id] ?? [];
  const [draft, setDraft] = useState("");
  const [thinking, setThinking] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length, thinking]);

  const send = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || thinking) return;
    setDraft("");
    addMessage(repair.id, { role: "user", text: trimmed });
    setThinking(true);
    try {
      const reply = await askAgent(repair, [
        ...messages,
        { id: "pending", role: "user", text: trimmed },
      ]);
      addMessage(repair.id, { role: "agent", text: reply });
    } catch {
      addMessage(repair.id, {
        role: "agent",
        text: "The agent couldn't be reached. Try again.",
      });
    } finally {
      setThinking(false);
    }
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <span className="flex size-10 items-center justify-center rounded-full bg-orange-50 text-orange-600">
              <Bot size={20} />
            </span>
            <p className="max-w-xs text-sm text-zinc-500">
              Ask the repair agent about this job: symptoms, error codes,
              schematics, or parts.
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
        {messages.map((m) => (
          <div
            key={m.id}
            className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
          >
            <p
              className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm leading-relaxed ${
                m.role === "user"
                  ? "bg-zinc-900 text-white"
                  : "border border-zinc-200 bg-white text-zinc-800"
              }`}
            >
              {m.text}
            </p>
          </div>
        ))}
        {thinking && <p className="text-xs text-zinc-400">Agent is thinking…</p>}
        <div ref={end} />
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
        className="flex gap-2 border-t border-zinc-200 bg-white p-3"
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={`Ask about ${repair.id}…`}
          aria-label="Message the repair agent"
          className={field}
        />
        <button
          type="submit"
          disabled={!draft.trim() || thinking}
          aria-label="Send"
          className="rounded-md bg-zinc-900 px-3 text-white hover:bg-zinc-700 disabled:opacity-40"
        >
          <SendHorizontal size={16} />
        </button>
      </form>
    </section>
  );
}

export default function WorkspacePage() {
  const { id } = useParams<{ id: string }>();
  const { technicians, repairs, events, update, addNote, agentRepairId } =
    useStore();
  const [picked, setPicked] = useState<string | null>(agentRepairId);
  const [tab, setTab] = useState<"agent" | "log">("agent");

  const tech = technicians.find((t) => t.id === id);
  if (!tech)
    return (
      <p className="text-sm text-zinc-500">
        Technician not found.{" "}
        <Link href="/technicians" className="underline">
          Back to technicians
        </Link>
      </p>
    );

  const mine = repairs
    .filter((r) => r.technicianId === tech.id)
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done"));
  const selected = mine.find((r) => r.id === picked) ?? mine[0];
  const history = selected
    ? events.filter((e) => e.repairId === selected.id)
    : [];
  const logged = totalMinutes(history);

  return (
    <>
      <header className="flex items-center gap-3">
        <Link
          href="/technicians"
          aria-label="Back to technicians"
          className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100"
        >
          <ArrowLeft size={18} />
        </Link>
        <Avatar tech={tech} size={36} />
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {tech.name}&apos;s workspace
          </h1>
          <p className="text-sm text-zinc-500">
            {tech.role} · {mine.filter((r) => r.status !== "done").length} active
            repairs
          </p>
        </div>
      </header>

      <div className="flex min-h-[28rem] flex-1 flex-col gap-4 lg:flex-row">
        <aside className="flex max-h-64 shrink-0 flex-col lg:max-h-none lg:w-72 rounded-xl border border-zinc-200 bg-white">
          <h2 className="border-b border-zinc-100 px-4 py-3 text-sm font-medium">
            Assigned repairs
          </h2>
          <ul className="flex-1 space-y-1 overflow-y-auto p-2">
            {mine.map((r) => {
              const due = dueInfo(r.dueDate);
              const done = r.status === "done";
              return (
                <li key={r.id}>
                  <button
                    onClick={() => setPicked(r.id)}
                    aria-pressed={selected?.id === r.id}
                    className={`w-full rounded-lg border p-3 text-left transition ${
                      selected?.id === r.id
                        ? "border-zinc-900 bg-zinc-50"
                        : "border-transparent hover:bg-zinc-50"
                    } ${done ? "opacity-60" : ""}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-zinc-400">
                        {r.id}
                      </span>
                      <PriorityBadge priority={r.priority} />
                    </div>
                    <p className="mt-1 text-sm font-medium leading-snug">
                      {r.device}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-500">
                      {STATUS_LABEL[r.status]}
                      {!done && (
                        <span className={due.overdue ? "text-red-600" : ""}>
                          {" · "}
                          {due.text}
                        </span>
                      )}
                    </p>
                  </button>
                </li>
              );
            })}
            {mine.length === 0 && (
              <li className="px-2 py-8 text-center text-xs text-zinc-400">
                Nothing assigned yet.
              </li>
            )}
          </ul>
        </aside>

        {selected ? (
          <div className="flex min-h-96 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50">
            <div className="border-b border-zinc-200 bg-white px-5 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold">{selected.device}</h2>
                  <p className="text-sm text-zinc-500">
                    {selected.id} · {selected.customer} · {selected.category}
                  </p>
                </div>
                <select
                  aria-label="Status"
                  className={fieldBase}
                  value={selected.status}
                  onChange={(e) =>
                    update(
                      selected.id,
                      { status: e.target.value as Status },
                      tech.name,
                    )
                  }
                >
                  {Object.entries(STATUS_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
              <p className="mt-2 text-sm leading-relaxed text-zinc-700">
                {selected.issue}
              </p>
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
            </div>
            <div className="flex items-center gap-1 border-b border-zinc-200 bg-white px-3 py-1.5">
              {(
                [
                  ["agent", "Agent"],
                  ["log", `Work log (${history.length})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  aria-pressed={tab === key}
                  className={`rounded px-2.5 py-1 text-xs font-medium ${
                    tab === key ? "bg-zinc-900 text-white" : "text-zinc-500"
                  }`}
                >
                  {label}
                </button>
              ))}
              {logged > 0 && (
                <span className="ml-auto text-xs text-zinc-500">
                  {formatMinutes(logged)} logged
                </span>
              )}
            </div>
            {tab === "agent" ? (
              <AgentChat key={selected.id} repair={selected} />
            ) : (
              <section className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <NoteComposer
                    key={selected.id}
                    onAdd={(text, minutes) =>
                      addNote(selected.id, text, minutes, tech.name)
                    }
                  />
                </div>
                <Timeline events={history} />
              </section>
            )}
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-300 text-sm text-zinc-400">
            Assign a repair to {tech.name} to start working with the agent.
          </div>
        )}
      </div>
    </>
  );
}
