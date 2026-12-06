"use client";

import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { PRIORITIES, type Priority, type Technician } from "@/lib/data";
import { MACHINES } from "@/lib/machines";
import type { NewRepair } from "@/lib/store";
import { ImageDropzone, field } from "./ui";

const inDays = (n: number) =>
  new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

export function NewRepairDialog({
  technicians,
  onClose,
  onCreate,
}: {
  technicians: Technician[];
  onClose: () => void;
  onCreate: (repair: NewRepair) => void;
}) {
  const [form, setForm] = useState<NewRepair>(() => ({
    // Both are set together by choosing a machine.
    device: "",
    category: "",
    customer: "",
    issue: "",
    priority: "medium",
    technicianId: null,
    dueDate: inDays(3),
    images: [],
  }));
  const set = <K extends keyof NewRepair>(k: K, v: NewRepair[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const label = "block text-xs font-medium text-zinc-500";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-zinc-900/30" onClick={onClose} />
      <form
        role="dialog"
        aria-label="New repair"
        onSubmit={(e) => {
          e.preventDefault();
          onCreate(form);
        }}
        className="relative flex max-h-full w-full max-w-lg flex-col rounded-xl bg-white shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-zinc-100 px-5 py-3.5">
          <h2 className="text-base font-semibold text-zinc-900">New repair</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
          >
            <X size={18} />
          </button>
        </header>

        <div className="grid grid-cols-2 gap-3 overflow-y-auto px-5 py-4">
          <label className={`${label} col-span-2`}>
            Machine
            <select
              required
              autoFocus
              className={`${field} mt-1`}
              value={form.device}
              onChange={(e) => {
                const machine = MACHINES.find((m) => m.name === e.target.value);
                setForm((f) => ({
                  ...f,
                  device: machine?.name ?? "",
                  category: machine?.category ?? f.category,
                }));
              }}
            >
              <option value="" disabled>
                Choose a machine…
              </option>
              {MACHINES.map((m) => (
                <option key={m.manual} value={m.name}>
                  {m.name} ({m.category})
                </option>
              ))}
            </select>
          </label>
          <label className={`${label} col-span-2`}>
            Customer
            <input
              required
              placeholder="Business name"
              className={`${field} mt-1`}
              value={form.customer}
              onChange={(e) => set("customer", e.target.value)}
            />
          </label>
          <label className={`${label} col-span-2`}>
            Reported issue
            <textarea
              required
              rows={3}
              placeholder="Symptoms, error codes, what the customer said…"
              className={`${field} mt-1 resize-none`}
              value={form.issue}
              onChange={(e) => set("issue", e.target.value)}
            />
          </label>
          <label className={label}>
            Priority
            <select
              className={`${field} mt-1 capitalize`}
              value={form.priority}
              onChange={(e) => set("priority", e.target.value as Priority)}
            >
              {PRIORITIES.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
          <label className={label}>
            Due date
            <input
              type="date"
              required
              className={`${field} mt-1`}
              value={form.dueDate}
              onChange={(e) => set("dueDate", e.target.value)}
            />
          </label>
          <label className={`${label} col-span-2`}>
            Assign to
            <select
              className={`${field} mt-1`}
              value={form.technicianId ?? ""}
              onChange={(e) => set("technicianId", e.target.value || null)}
            >
              <option value="">Leave unassigned</option>
              {technicians.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} — {t.specialties.join(", ")}
                </option>
              ))}
            </select>
          </label>
          <div className="col-span-2">
            <p className={label}>Photos</p>
            {form.images.length > 0 && (
              <div className="mt-1.5 grid grid-cols-5 gap-2">
                {form.images.map((src, i) => (
                  <button
                    key={i}
                    type="button"
                    title="Remove"
                    onClick={() =>
                      set(
                        "images",
                        form.images.filter((_, j) => j !== i),
                      )
                    }
                    className="group relative aspect-square"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={src}
                      alt={`Photo ${i + 1}`}
                      className="size-full rounded-md object-cover group-hover:opacity-60"
                    />
                    <X
                      size={16}
                      className="absolute inset-0 m-auto hidden text-zinc-900 group-hover:block"
                    />
                  </button>
                ))}
              </div>
            )}
            <div className="mt-1.5">
              <ImageDropzone
                onImages={(urls) => set("images", [...form.images, ...urls])}
              />
            </div>
          </div>
        </div>

        <footer className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700"
          >
            Create repair
          </button>
        </footer>
      </form>
    </div>
  );
}
