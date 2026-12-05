"use client";

import { Bot, Clock, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  PRIORITIES,
  STATUS_LABEL,
  formatMinutes,
  type ActivityEvent,
  type Repair,
  type Status,
  type Technician,
} from "@/lib/data";
import { NoteComposer, Timeline, totalMinutes } from "./activity";
import { ImageDropzone, PriorityBadge, field } from "./ui";

/** Edits locally and saves on blur, so one edit is one history entry. */
function IssueField({
  value,
  onCommit,
}: {
  value: string;
  onCommit: (v: string) => void;
}) {
  const [text, setText] = useState(value);
  return (
    <textarea
      rows={4}
      className={`${field} mt-1 resize-none`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
    />
  );
}

export function RepairDrawer({
  repair,
  technicians,
  events,
  onClose,
  onUpdate,
  onAssign,
  onAddNote,
  onOpenAgent,
}: {
  repair: Repair;
  technicians: Technician[];
  /** This repair's history, newest first. */
  events: ActivityEvent[];
  onClose: () => void;
  onUpdate: (id: string, patch: Partial<Repair>) => void;
  onAssign: (id: string, techId: string | null) => void;
  onAddNote: (text: string, minutes?: number) => void;
  /** Undefined while the repair has no technician. */
  onOpenAgent?: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const logged = totalMinutes(events);

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-zinc-900/20" onClick={onClose} />
      <aside
        role="dialog"
        aria-label={`Repair ${repair.id}`}
        className="relative flex h-full w-full max-w-md flex-col bg-white shadow-xl"
      >
        <header className="flex items-start justify-between gap-3 border-b border-zinc-100 px-5 py-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs text-zinc-400">{repair.id}</span>
              <PriorityBadge priority={repair.priority} />
            </div>
            <h2 className="mt-1 text-base font-semibold text-zinc-900">
              {repair.device}
            </h2>
            <p className="text-sm text-zinc-500">
              {repair.customer} · {repair.category}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
          >
            <X size={18} />
          </button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-2 gap-3">
            <label className="col-span-2 text-xs font-medium text-zinc-500">
              Technician
              <select
                className={`${field} mt-1`}
                value={repair.technicianId ?? ""}
                onChange={(e) => onAssign(repair.id, e.target.value || null)}
              >
                <option value="">Unassigned</option>
                {technicians.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} — {t.specialties.join(", ")}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-zinc-500">
              Status
              <select
                className={`${field} mt-1`}
                value={repair.status}
                disabled={!repair.technicianId}
                onChange={(e) =>
                  onUpdate(repair.id, { status: e.target.value as Status })
                }
              >
                {Object.entries(STATUS_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-zinc-500">
              Priority
              <select
                className={`${field} mt-1 capitalize`}
                value={repair.priority}
                onChange={(e) =>
                  onUpdate(repair.id, {
                    priority: e.target.value as Repair["priority"],
                  })
                }
              >
                {PRIORITIES.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label className="col-span-2 text-xs font-medium text-zinc-500">
              Due date
              <input
                type="date"
                className={`${field} mt-1`}
                value={repair.dueDate}
                onChange={(e) =>
                  e.target.value &&
                  onUpdate(repair.id, { dueDate: e.target.value })
                }
              />
            </label>
          </div>

          <label className="block text-xs font-medium text-zinc-500">
            Reported issue
            <IssueField
              key={`${repair.id}:${repair.issue}`}
              value={repair.issue}
              onCommit={(issue) => onUpdate(repair.id, { issue })}
            />
          </label>

          <section>
            <h3 className="text-xs font-medium text-zinc-500">
              Photos ({repair.images.length})
            </h3>
            <div className="mt-1.5 grid grid-cols-3 gap-2">
              {repair.images.map((src, i) => (
                <div key={i} className="group relative aspect-square">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={src}
                    alt={`Photo ${i + 1}`}
                    className="size-full rounded-lg object-cover"
                  />
                  <button
                    aria-label={`Remove photo ${i + 1}`}
                    onClick={() =>
                      onUpdate(repair.id, {
                        images: repair.images.filter((_, j) => j !== i),
                      })
                    }
                    className="absolute right-1 top-1 rounded bg-white/90 p-1 text-zinc-600 opacity-0 shadow transition hover:text-red-600 group-hover:opacity-100"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
              <ImageDropzone
                compact
                onImages={(urls) =>
                  onUpdate(repair.id, { images: [...repair.images, ...urls] })
                }
              />
            </div>
          </section>

          <section className="border-t border-zinc-100 pt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium text-zinc-500">
                History ({events.length})
              </h3>
              {logged > 0 && (
                <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
                  <Clock size={12} />
                  {formatMinutes(logged)} logged
                </span>
              )}
            </div>
            <div className="mt-2 rounded-lg bg-zinc-50 p-3">
              <NoteComposer
                onAdd={onAddNote}
                placeholder="Add a note to this repair…"
              />
            </div>
            <div className="mt-4">
              <Timeline events={events} />
            </div>
          </section>
        </div>

        <footer className="border-t border-zinc-100 px-5 py-3">
          <button
            disabled={!onOpenAgent}
            onClick={onOpenAgent}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:bg-zinc-100 disabled:text-zinc-400"
            title={onOpenAgent ? undefined : "Assign a technician first"}
          >
            <Bot size={16} />
            Open in technician workspace
          </button>
        </footer>
      </aside>
    </div>
  );
}
