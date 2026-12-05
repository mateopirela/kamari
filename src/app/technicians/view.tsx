"use client";

import { ArrowRight, Mail, Plus, Send, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { PageHeader, primaryButton } from "@/components/shell";
import { Avatar, PriorityBadge, field } from "@/components/ui";
import { sendSignInLink } from "@/lib/backend";
import { STATUS_LABEL, type Technician } from "@/lib/data";
import { useStore, type NewTechnician } from "@/lib/store";

const AVAILABILITY: Record<Technician["availability"], [string, string]> = {
  available: ["Available", "bg-emerald-500"],
  busy: ["Busy", "bg-amber-500"],
  off: ["Off today", "bg-zinc-300"],
};

function AddTechnicianDialog({
  takenEmails,
  onClose,
  onAdd,
}: {
  /** Lowercased emails already on the team. */
  takenEmails: string[];
  onClose: () => void;
  onAdd: (t: NewTechnician) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const duplicate = takenEmails.includes(email.trim().toLowerCase());
  const [role, setRole] = useState("Technician");
  const [specialties, setSpecialties] = useState("");
  const [capacity, setCapacity] = useState(4);
  const label = "block text-xs font-medium text-zinc-500";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-zinc-900/30" onClick={onClose} />
      <form
        role="dialog"
        aria-label="Add technician"
        onSubmit={(e) => {
          e.preventDefault();
          if (duplicate) return;
          onAdd({
            name: name.trim(),
            email: email.trim().toLowerCase(),
            role: role.trim(),
            capacity,
            availability: "available",
            specialties: specialties
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          });
        }}
        className="relative w-full max-w-sm rounded-xl bg-white shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-zinc-100 px-5 py-3.5">
          <h2 className="text-base font-semibold">Add technician</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100"
          >
            <X size={18} />
          </button>
        </header>
        <div className="space-y-3 px-5 py-4">
          <label className={label}>
            Name
            <input
              required
              autoFocus
              className={`${field} mt-1`}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className={label}>
            Email
            <input
              type="email"
              required
              placeholder="name@gmail.com"
              aria-invalid={duplicate}
              className={`${field} mt-1 ${duplicate ? "border-red-400" : ""}`}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <span
              className={`mt-1 block font-normal ${duplicate ? "text-red-600" : "text-zinc-400"}`}
            >
              {duplicate
                ? "Someone on the team already uses this email."
                : "We'll email them a sign-in link. Only this email can open their workspace."}
            </span>
          </label>
          <label className={label}>
            Role
            <input
              required
              className={`${field} mt-1`}
              value={role}
              onChange={(e) => setRole(e.target.value)}
            />
          </label>
          <label className={label}>
            Specialties (comma separated)
            <input
              placeholder="Ovens, Control boards"
              className={`${field} mt-1`}
              value={specialties}
              onChange={(e) => setSpecialties(e.target.value)}
            />
          </label>
          <label className={label}>
            Max repairs at once
            <input
              type="number"
              min={1}
              max={20}
              required
              className={`${field} mt-1`}
              value={capacity}
              onChange={(e) => setCapacity(Number(e.target.value))}
            />
          </label>
        </div>
        <footer className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100"
          >
            Cancel
          </button>
          <button type="submit" className={primaryButton}>
            Add technician
          </button>
        </footer>
      </form>
    </div>
  );
}

export default function TechniciansPage() {
  const { technicians, repairs, addTechnician, setOpenId } = useStore();
  const [adding, setAdding] = useState(false);
  /** Per-email result of the last invite attempt. */
  const [invites, setInvites] = useState<Record<string, "sending" | "sent" | "failed">>({});

  const invite = async (email: string) => {
    setInvites((i) => ({ ...i, [email]: "sending" }));
    const error = await sendSignInLink(email);
    setInvites((i) => ({ ...i, [email]: error ? "failed" : "sent" }));
  };

  return (
    <>
      <PageHeader
        title="Technicians"
        subtitle="Your team, their workload, and their workspaces."
        action={
          <button onClick={() => setAdding(true)} className={primaryButton}>
            <Plus size={16} />
            Add technician
          </button>
        }
      />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {technicians.map((t) => {
          const mine = repairs.filter((r) => r.technicianId === t.id);
          const active = mine.filter((r) => r.status !== "done");
          const [availability, dot] = AVAILABILITY[t.availability];
          return (
            <article
              key={t.id}
              className="flex flex-col rounded-xl border border-zinc-200 bg-white"
            >
              <div className="flex items-center gap-3 p-4">
                <Avatar tech={t} size={40} />
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-semibold">{t.name}</h2>
                  <p className="flex items-center gap-1.5 text-xs text-zinc-500">
                    <span className={`size-1.5 rounded-full ${dot}`} />
                    {availability} · {t.role}
                  </p>
                  {t.email && (
                    <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-zinc-400">
                      <Mail size={11} className="shrink-0" />
                      <span className="truncate">{t.email}</span>
                    </p>
                  )}
                </div>
                <div className="text-right">
                  <p className="text-lg font-semibold tabular-nums leading-none">
                    {active.length}
                    <span className="text-sm font-normal text-zinc-400">
                      /{t.capacity}
                    </span>
                  </p>
                  <p className="mt-1 text-[11px] text-zinc-500">
                    {mine.length - active.length} done
                  </p>
                </div>
              </div>
              {t.specialties.length > 0 && (
                <div className="flex flex-wrap gap-1 px-4 pb-3">
                  {t.specialties.map((s) => (
                    <span
                      key={s}
                      className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600"
                    >
                      {s}
                    </span>
                  ))}
                </div>
              )}
              <ul className="flex-1 border-t border-zinc-100 p-2">
                {active.map((r) => (
                  <li key={r.id}>
                    <button
                      onClick={() => setOpenId(r.id)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-zinc-50"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{r.device}</span>
                        <span className="text-xs text-zinc-500">
                          {STATUS_LABEL[r.status]} · {r.customer}
                        </span>
                      </span>
                      <PriorityBadge priority={r.priority} />
                    </button>
                  </li>
                ))}
                {active.length === 0 && (
                  <li className="px-2 py-4 text-center text-xs text-zinc-400">
                    No active repairs
                  </li>
                )}
              </ul>
              {t.email && (
                <div className="flex items-center justify-between gap-2 border-t border-zinc-100 px-4 py-2 text-xs">
                  <span
                    className={
                      invites[t.email] === "failed" ? "text-red-600" : "text-zinc-500"
                    }
                  >
                    {invites[t.email] === "sent"
                      ? "Sign-in link sent"
                      : invites[t.email] === "failed"
                        ? "Couldn't send the email"
                        : invites[t.email] === "sending"
                          ? "Sending…"
                          : "Signs in with this email"}
                  </span>
                  <button
                    onClick={() => invite(t.email!)}
                    disabled={invites[t.email] === "sending"}
                    className="inline-flex items-center gap-1 font-medium text-zinc-700 hover:text-zinc-900 disabled:opacity-40"
                  >
                    <Send size={11} />
                    {invites[t.email] === "sent" ? "Send again" : "Send sign-in link"}
                  </button>
                </div>
              )}
              <Link
                href={`/technicians/${t.id}`}
                className="flex items-center justify-between border-t border-zinc-100 px-4 py-2.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50"
              >
                Open workspace
                <ArrowRight size={15} />
              </Link>
            </article>
          );
        })}
      </div>
      {adding && (
        <AddTechnicianDialog
          takenEmails={technicians.flatMap((t) =>
            t.email ? [t.email.toLowerCase()] : [],
          )}
          onClose={() => setAdding(false)}
          onAdd={async (t) => {
            setAdding(false);
            // Invite only once they are saved; unsaved emails get no access anyway.
            if ((await addTechnician(t)) && t.email) invite(t.email);
          }}
        />
      )}
    </>
  );
}
