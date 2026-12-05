"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { Avatar } from "@/components/ui";
import { useStore } from "@/lib/store";

/** Stand-in for technician sign-in: pick who you are. */
export default function TechnicianPickerView() {
  const { technicians, repairs } = useStore();

  return (
    <div className="mx-auto w-full max-w-md py-6">
      <h1 className="text-xl font-semibold tracking-tight">Who&apos;s working?</h1>
      <p className="mt-1 text-sm text-zinc-500">
        Pick your name to see your repairs.
      </p>
      <ul className="mt-5 space-y-2">
        {technicians.map((t) => {
          const active = repairs.filter(
            (r) => r.technicianId === t.id && r.status !== "done",
          ).length;
          return (
            <li key={t.id}>
              <Link
                href={`/tech/${t.id}`}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 bg-white p-3 hover:border-zinc-300 hover:bg-zinc-50"
              >
                <Avatar tech={t} size={40} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {t.name}
                  </span>
                  <span className="text-xs text-zinc-500">
                    {t.role} · {active} active repair{active === 1 ? "" : "s"}
                  </span>
                </span>
                <ArrowRight size={16} className="text-zinc-400" />
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
