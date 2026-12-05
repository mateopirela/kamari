"use client";

import {
  ArrowLeft,
  BookOpen,
  Bot,
  FileText,
  NotebookPen,
  Paperclip,
  Search,
  SendHorizontal,
  X,
} from "lucide-react";
import Link from "next/link";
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
import { useStore } from "@/lib/store";
import { NoteComposer, Timeline, totalMinutes } from "./activity";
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

type Tab = "agent" | "knowledge" | "log";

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
  const { chats, docs, addMessage, update } = useStore();
  const messages = chats[repair.id] ?? [];
  const [draft, setDraft] = useState("");
  const [attached, setAttached] = useState<string[]>([]);
  const [thinking, setThinking] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length, thinking]);

  const attach = async (files: Iterable<File>) => {
    const urls = await readImages(files);
    if (urls.length) setAttached((a) => [...a, ...urls]);
  };

  const send = async (text: string, images: string[] = []) => {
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
      });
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
      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4 sm:px-5">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-3 py-6 text-center">
            <span className="flex size-10 items-center justify-center rounded-full bg-orange-50 text-orange-600">
              <Bot size={20} />
            </span>
            <p className="max-w-xs text-sm text-zinc-500">
              Ask about this job or send a photo of what you&apos;re seeing:
              symptoms, error codes, schematics, parts.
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
            </div>
          );
        })}
        {thinking && <p className="text-xs text-zinc-400">Agent is thinking…</p>}
        <div ref={end} />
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
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            aria-label="Attach photos"
            title="Attach photos"
            className="rounded-md border border-zinc-200 px-2.5 text-zinc-600 hover:bg-zinc-50"
          >
            <Paperclip size={16} />
          </button>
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
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                attach(e.clipboardData.files);
              }
            }}
            placeholder={`Ask about ${repair.id}…`}
            aria-label="Message the repair agent"
            className={field}
          />
          <button
            type="submit"
            disabled={(!draft.trim() && attached.length === 0) || thinking}
            aria-label="Send"
            className="rounded-md bg-zinc-900 px-3 text-white hover:bg-zinc-700 disabled:opacity-40"
          >
            <SendHorizontal size={16} />
          </button>
        </div>
      </form>
    </section>
  );
}

function DocCard({ doc }: { doc: KnowledgeDoc }) {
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

export function Workspace({
  techId,
  mode,
}: {
  techId: string;
  /** "owner": the owner looking in. "technician": the technician's own view. */
  mode: "owner" | "technician";
}) {
  const { technicians, repairs, events, update, addNote, addDoc, agentRepairId } =
    useStore();
  const [picked, setPicked] = useState<string | null>(agentRepairId);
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

  const mine = repairs
    .filter((r) => r.technicianId === tech.id)
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done"));
  const selected = mine.find((r) => r.id === picked) ?? mine[0];
  const history = selected
    ? events.filter((e) => e.repairId === selected.id)
    : [];
  const logged = totalMinutes(history);
  const active = mine.filter((r) => r.status !== "done").length;

  const tabs: [Tab, string][] = [
    ["agent", "Agent"],
    ["knowledge", "Knowledge"],
    ["log", `Work log (${history.length})`],
  ];

  return (
    <>
      <header className="flex items-center gap-3">
        <Link
          href={back}
          aria-label={mode === "owner" ? "Back to technicians" : "Switch technician"}
          className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100"
        >
          <ArrowLeft size={18} />
        </Link>
        <Avatar tech={tech} size={36} />
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {mode === "owner" ? `${tech.name}'s workspace` : "My repairs"}
          </h1>
          <p className="text-sm text-zinc-500">
            {mode === "owner" ? tech.role : tech.name} · {active} active repair
            {active === 1 ? "" : "s"}
          </p>
        </div>
      </header>

      <div className="flex min-h-[28rem] flex-1 flex-col gap-4 lg:flex-row">
        <aside className="flex max-h-64 shrink-0 flex-col rounded-xl border border-zinc-200 bg-white lg:max-h-none lg:w-72">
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
                    onClick={() => {
                      setPicked(r.id);
                      setKbQuery("");
                    }}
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
          <div className="flex min-h-[32rem] min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50">
            <div className="border-b border-zinc-200 bg-white px-4 py-4 sm:px-5">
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

            <div className="flex items-center gap-1 overflow-x-auto border-b border-zinc-200 bg-white px-3 py-1.5">
              {tabs.map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  aria-pressed={tab === key}
                  className={`shrink-0 rounded px-2.5 py-1 text-xs font-medium ${
                    tab === key ? "bg-zinc-900 text-white" : "text-zinc-500"
                  }`}
                >
                  {label}
                </button>
              ))}
              {logged > 0 && (
                <span className="ml-auto shrink-0 pl-2 text-xs text-zinc-500">
                  {formatMinutes(logged)} logged
                </span>
              )}
            </div>

            {tab === "agent" && (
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
              <KnowledgePanel
                repair={selected}
                query={kbQuery}
                onQuery={setKbQuery}
              />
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
        ) : (
          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-400">
            {mode === "owner"
              ? `Assign a repair to ${tech.name} to start working with the agent.`
              : "No repairs assigned to you yet."}
          </div>
        )}
      </div>
    </>
  );
}
