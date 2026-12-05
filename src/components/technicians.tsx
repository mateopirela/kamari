"use client";

import { useState } from "react";
import type { Repair, Technician } from "@/lib/data";
import { Avatar } from "./ui";

const AVAILABILITY = {
  available: { label: "Available", dot: "bg-emerald-500" },
  busy: { label: "Busy", dot: "bg-amber-500" },
  off: { label: "Off today", dot: "bg-zinc-300" },
};

export function TechniciansPanel({
  technicians,
  repairs,
  selected,
  onSelect,
  onAssign,
}: {
  technicians: Technician[];
  repairs: Repair[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onAssign: (repairId: string, techId: string) => void;
}) {
  const [over, setOver] = useState<string | null>(null);

  return (
    <aside className="flex w-72 shrink-0 flex-col rounded-xl border border-zinc-200 bg-white">
      <header className="border-b border-zinc-100 px-4 py-3">
        <h2 className="text-sm font-medium text-zinc-900">Technicians</h2>
        <p className="mt-0.5 text-xs text-zinc-500">
          Drag a repair onto a technician to assign it.
        </p>
      </header>
      <ul className="flex-1 space-y-1 overflow-y-auto p-2">
        {technicians.map((t) => {
          const active = repairs.filter(
            (r) => r.technicianId === t.id && r.status !== "done",
          ).length;
          const load = Math.min(active / t.capacity, 1);
          const a = AVAILABILITY[t.availability];
          const isSelected = selected === t.id;
          return (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => onSelect(isSelected ? null : t.id)}
                onDragOver={(e) => {
                  if (!e.dataTransfer.types.includes("application/x-repair"))
                    return;
                  e.preventDefault();
                  setOver(t.id);
                }}
                onDragLeave={() => setOver(null)}
                onDrop={(e) => {
                  setOver(null);
                  const id = e.dataTransfer.getData("application/x-repair");
                  if (id) onAssign(id, t.id);
                }}
                aria-pressed={isSelected}
                className={`w-full rounded-lg border p-3 text-left transition ${
                  over === t.id
                    ? "border-orange-300 bg-orange-50"
                    : isSelected
                      ? "border-zinc-900 bg-zinc-50"
                      : "border-transparent hover:bg-zinc-50"
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <Avatar tech={t} size={32} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-zinc-900">
                      {t.name}
                    </p>
                    <p className="flex items-center gap-1.5 text-xs text-zinc-500">
                      <span className={`size-1.5 rounded-full ${a.dot}`} />
                      {a.label} · {t.role}
                    </p>
                  </div>
                </div>
                <div className="mt-2.5 flex items-center gap-2">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100">
                    <div
                      className={`h-full rounded-full ${
                        load >= 1
                          ? "bg-red-500"
                          : load >= 0.75
                            ? "bg-amber-500"
                            : "bg-emerald-500"
                      }`}
                      style={{ width: `${load * 100}%` }}
                    />
                  </div>
                  <span className="text-[11px] tabular-nums text-zinc-500">
                    {active}/{t.capacity}
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1">
                  {t.specialties.map((s) => (
                    <span
                      key={s}
                      className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600"
                    >
                      {s}
                    </span>
                  ))}
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
