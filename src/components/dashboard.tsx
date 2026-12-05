"use client";

import { Columns3, List, Plus, Search, X } from "lucide-react";
import { ActivityFeed } from "./activity";
import { useMemo, useState } from "react";
import { columnOf, dueInfo } from "@/lib/data";
import { useStore } from "@/lib/store";
import { Board, RepairList } from "./board";
import { PageHeader, primaryButton } from "./shell";
import { TechniciansPanel } from "./technicians";

export function Dashboard() {
  const { repairs, technicians, events, assign, move, setOpenId, setCreating } =
    useStore();
  const [side, setSide] = useState<"team" | "activity">("team");
  const [view, setView] = useState<"board" | "list">("board");
  const [query, setQuery] = useState("");
  const [techFilter, setTechFilter] = useState<string | null>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return repairs.filter(
      (r) =>
        (!techFilter || r.technicianId === techFilter) &&
        (!q ||
          [r.id, r.device, r.customer, r.issue, r.category].some((s) =>
            s.toLowerCase().includes(q),
          )),
    );
  }, [repairs, query, techFilter]);

  const stats = useMemo(() => {
    const open = repairs.filter((r) => columnOf(r) !== "done");
    return [
      { label: "Open repairs", value: open.length },
      {
        label: "Unassigned",
        value: open.filter((r) => !r.technicianId).length,
        warn: true,
      },
      {
        label: "In progress",
        value: open.filter((r) => columnOf(r) === "in_progress").length,
      },
      {
        label: "Overdue",
        value: open.filter((r) => dueInfo(r.dueDate).overdue).length,
        warn: true,
      },
      { label: "Completed", value: repairs.length - open.length },
    ];
  }, [repairs]);

  const filteredTech = technicians.find((t) => t.id === techFilter);
  const listProps = {
    repairs: visible,
    technicians,
    onOpen: setOpenId,
    onAssign: assign,
    onMove: move,
  };

  return (
    <>
      <PageHeader
        title="Dashboard"
        subtitle="Every repair in the shop and who is working on it."
        action={
          <button onClick={() => setCreating(true)} className={primaryButton}>
            <Plus size={16} />
            New repair
          </button>
        }
      />

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {stats.map((s) => (
          <div
            key={s.label}
            className="rounded-xl border border-zinc-200 bg-white px-4 py-3"
          >
            <p className="text-xs text-zinc-500">{s.label}</p>
            <p
              className={`mt-1 text-2xl font-semibold tabular-nums ${
                s.warn && s.value > 0 ? "text-orange-600" : ""
              }`}
            >
              {s.value}
            </p>
          </div>
        ))}
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-64 max-w-full">
          <Search
            size={15}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
          />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search repairs, customers…"
            aria-label="Search repairs"
            className="w-full rounded-md border border-zinc-200 bg-white py-1.5 pl-8 pr-2.5 text-sm outline-none focus:border-zinc-400"
          />
        </div>
        {filteredTech && (
          <button
            onClick={() => setTechFilter(null)}
            className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50"
          >
            {filteredTech.name}
            <X size={13} />
          </button>
        )}
        <div className="ml-auto flex rounded-md border border-zinc-200 bg-white p-0.5">
          {(
            [
              ["board", Columns3, "Board"],
              ["list", List, "List"],
            ] as const
          ).map(([key, Icon, label]) => (
            <button
              key={key}
              onClick={() => setView(key)}
              aria-pressed={view === key}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium ${
                view === key ? "bg-zinc-900 text-white" : "text-zinc-500"
              }`}
            >
              <Icon size={13} />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex min-h-96 flex-1 gap-4">
        {view === "board" ? (
          <Board {...listProps} />
        ) : (
          <RepairList {...listProps} />
        )}
        <div className="hidden flex-col gap-2 lg:flex">
          <div className="flex rounded-md border border-zinc-200 bg-white p-0.5">
            {(
              [
                ["team", "Team"],
                ["activity", "Activity"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setSide(key)}
                aria-pressed={side === key}
                className={`flex-1 rounded px-2.5 py-1 text-xs font-medium ${
                  side === key ? "bg-zinc-900 text-white" : "text-zinc-500"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex min-h-0 flex-1">
            {side === "team" ? (
              <TechniciansPanel
                technicians={technicians}
                repairs={repairs}
                selected={techFilter}
                onSelect={setTechFilter}
                onAssign={assign}
              />
            ) : (
              <ActivityFeed events={events} onOpenRepair={setOpenId} />
            )}
          </div>
        </div>
      </div>
    </>
  );
}
