"use client";

import { CalendarDays, Cpu, Images } from "lucide-react";
import { useState } from "react";
import {
  COLUMNS,
  STATUS_LABEL,
  columnOf,
  dueInfo,
  type ColumnKey,
  type Repair,
  type Technician,
} from "@/lib/data";
import { Avatar, PriorityBadge } from "./ui";

interface Props {
  repairs: Repair[];
  technicians: Technician[];
  onOpen: (id: string) => void;
  onAssign: (id: string, techId: string | null) => void;
  onMove: (id: string, column: ColumnKey) => void;
}

function AssignSelect({
  repair,
  technicians,
  onAssign,
}: Pick<Props, "technicians" | "onAssign"> & { repair: Repair }) {
  return (
    <select
      value={repair.technicianId ?? ""}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onAssign(repair.id, e.target.value || null)}
      className="min-w-0 max-w-full cursor-pointer truncate rounded border border-transparent bg-transparent py-0.5 text-xs text-zinc-600 outline-none hover:border-zinc-200 focus:border-zinc-300"
      aria-label={`Assign ${repair.id}`}
    >
      <option value="">Unassigned</option>
      {technicians.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name}
        </option>
      ))}
    </select>
  );
}

function Due({ repair }: { repair: Repair }) {
  const due = dueInfo(repair.dueDate);
  if (repair.status === "done" && repair.technicianId)
    return <span className="text-zinc-400">Completed</span>;
  return (
    <span
      suppressHydrationWarning
      className={`inline-flex items-center gap-1 ${due.overdue ? "font-medium text-red-600" : "text-zinc-500"}`}
    >
      <CalendarDays size={12} />
      {due.text}
    </span>
  );
}

function RepairCard({
  repair,
  technicians,
  onOpen,
  onAssign,
}: Omit<Props, "repairs" | "onMove"> & { repair: Repair }) {
  const tech = technicians.find((t) => t.id === repair.technicianId);
  return (
    <article
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-repair", repair.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={() => onOpen(repair.id)}
      className="cursor-pointer rounded-lg border border-zinc-200 bg-white p-3 shadow-xs transition hover:border-zinc-300 hover:shadow-sm active:cursor-grabbing"
    >
      {repair.images[0] && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={repair.images[0]}
          alt=""
          className="mb-2.5 h-24 w-full rounded-md object-cover"
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-zinc-400">{repair.id}</span>
        <PriorityBadge priority={repair.priority} />
      </div>
      <h3 className="mt-1.5 text-sm font-medium leading-snug text-zinc-900">
        {repair.device}
      </h3>
      <p className="mt-0.5 text-xs text-zinc-500">{repair.customer}</p>
      <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-zinc-600">
        {repair.issue}
      </p>
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-zinc-100 pt-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <Avatar tech={tech} size={20} />
          <AssignSelect
            repair={repair}
            technicians={technicians}
            onAssign={onAssign}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {repair.images.length > 0 && (
            <span className="inline-flex items-center gap-1 text-zinc-400">
              <Images size={12} />
              {repair.images.length}
            </span>
          )}
          <Due repair={repair} />
        </div>
      </div>
    </article>
  );
}

export function Board(props: Props) {
  const { repairs, onMove } = props;
  const [over, setOver] = useState<ColumnKey | null>(null);

  return (
    <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
      {COLUMNS.map((col) => {
        const items = repairs.filter((r) => columnOf(r) === col.key);
        return (
          <section
            key={col.key}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes("application/x-repair")) return;
              e.preventDefault();
              setOver(col.key);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node))
                setOver(null);
            }}
            onDrop={(e) => {
              setOver(null);
              const id = e.dataTransfer.getData("application/x-repair");
              if (id) onMove(id, col.key);
            }}
            className={`flex w-64 shrink-0 flex-col rounded-xl p-2 transition-colors xl:w-auto xl:min-w-56 xl:flex-1 ${
              over === col.key ? "bg-orange-50 ring-1 ring-orange-200" : "bg-zinc-100/70"
            }`}
          >
            <header className="flex items-center gap-2 px-1.5 py-1.5">
              <span className={`size-2 rounded-full ${col.dot}`} />
              <h2 className="text-[13px] font-medium text-zinc-700">
                {col.label}
              </h2>
              <span className="text-xs text-zinc-400">{items.length}</span>
            </header>
            <div className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto">
              {items.map((r) => (
                <RepairCard key={r.id} repair={r} {...props} />
              ))}
              {items.length === 0 && (
                <p className="px-2 py-6 text-center text-xs text-zinc-400">
                  {col.key === "unassigned"
                    ? "Everything is assigned"
                    : "Drop a repair here"}
                </p>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function RepairList({ repairs, technicians, onOpen, onAssign }: Props) {
  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-zinc-200 bg-white">
      <table className="w-full text-left text-sm">
        <thead className="sticky top-0 bg-zinc-50 text-xs text-zinc-500">
          <tr>
            {["ID", "Device", "Customer", "Priority", "Status", "Technician", "Due"].map(
              (h) => (
                <th key={h} className="px-3 py-2 font-medium">
                  {h}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {repairs.map((r) => {
            const tech = technicians.find((t) => t.id === r.technicianId);
            return (
              <tr
                key={r.id}
                onClick={() => onOpen(r.id)}
                className="cursor-pointer border-t border-zinc-100 hover:bg-zinc-50"
              >
                <td className="px-3 py-2.5 font-mono text-xs text-zinc-400">
                  {r.id}
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center gap-2 font-medium text-zinc-900">
                    <Cpu size={14} className="shrink-0 text-zinc-400" />
                    {r.device}
                  </div>
                </td>
                <td className="px-3 py-2.5 text-zinc-600">{r.customer}</td>
                <td className="px-3 py-2.5">
                  <PriorityBadge priority={r.priority} />
                </td>
                <td className="px-3 py-2.5 text-zinc-600">
                  {r.technicianId ? STATUS_LABEL[r.status] : "Unassigned"}
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center gap-1.5">
                    <Avatar tech={tech} size={20} />
                    <AssignSelect
                      repair={r}
                      technicians={technicians}
                      onAssign={onAssign}
                    />
                  </div>
                </td>
                <td className="px-3 py-2.5 text-xs">
                  <Due repair={r} />
                </td>
              </tr>
            );
          })}
          {repairs.length === 0 && (
            <tr>
              <td colSpan={7} className="px-3 py-10 text-center text-zinc-400">
                No repairs match.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
