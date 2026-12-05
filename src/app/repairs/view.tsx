"use client";

import { Plus, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { RepairList } from "@/components/board";
import { PageHeader, primaryButton } from "@/components/shell";
import { field, fieldBase } from "@/components/ui";
import { COLUMNS, PRIORITIES, columnOf } from "@/lib/data";
import { useStore } from "@/lib/store";

export default function RepairsPage() {
  const { repairs, technicians, assign, move, setOpenId, setCreating } =
    useStore();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [tech, setTech] = useState("");

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return repairs.filter(
      (r) =>
        (!status || columnOf(r) === status) &&
        (!priority || r.priority === priority) &&
        (!tech || r.technicianId === tech) &&
        (!q ||
          [r.id, r.device, r.customer, r.issue, r.category].some((s) =>
            s.toLowerCase().includes(q),
          )),
    );
  }, [repairs, query, status, priority, tech]);

  const select = fieldBase;

  return (
    <>
      <PageHeader
        title="Repairs"
        subtitle={`${visible.length} of ${repairs.length} repairs`}
        action={
          <button onClick={() => setCreating(true)} className={primaryButton}>
            <Plus size={16} />
            New repair
          </button>
        }
      />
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
            className={`${field} pl-8`}
          />
        </div>
        <select
          aria-label="Status"
          className={select}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">All statuses</option>
          {COLUMNS.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Priority"
          className={`${select} capitalize`}
          value={priority}
          onChange={(e) => setPriority(e.target.value)}
        >
          <option value="">All priorities</option>
          {PRIORITIES.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select
          aria-label="Technician"
          className={select}
          value={tech}
          onChange={(e) => setTech(e.target.value)}
        >
          <option value="">All technicians</option>
          {technicians.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>
      <RepairList
        repairs={visible}
        technicians={technicians}
        onOpen={setOpenId}
        onAssign={assign}
        onMove={move}
      />
    </>
  );
}
