"use client";

import { PageHeader } from "@/components/shell";
import { field } from "@/components/ui";
import { useStore } from "@/lib/store";

export default function SettingsPage() {
  const { company, setCompany, reset, repairs, technicians, docs } = useStore();
  const label = "block text-xs font-medium text-zinc-500";

  return (
    <>
      <PageHeader title="Settings" subtitle="Company profile and demo data." />

      <section className="max-w-xl rounded-xl border border-zinc-200 bg-white p-5">
        <h2 className="text-sm font-semibold">Company</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={label}>
            Company name
            <input
              className={`${field} mt-1`}
              value={company.name}
              onChange={(e) => setCompany({ name: e.target.value })}
            />
          </label>
          <label className={label}>
            Owner
            <input
              className={`${field} mt-1`}
              value={company.owner}
              onChange={(e) => setCompany({ owner: e.target.value })}
            />
          </label>
        </div>
        <p className="mt-3 text-xs text-zinc-500">Changes save automatically.</p>
      </section>

      <section className="max-w-xl rounded-xl border border-zinc-200 bg-white p-5">
        <h2 className="text-sm font-semibold">Demo data</h2>
        <p className="mt-1 text-sm text-zinc-600">
          Everything is stored in this browser: {repairs.length} repairs,{" "}
          {technicians.length} technicians, {docs.length} documents.
        </p>
        <button
          onClick={() => {
            if (
              window.confirm(
                "Reset all repairs, technicians, documents and chats to the sample data? This can't be undone.",
              )
            )
              reset();
          }}
          className="mt-3 rounded-md border border-red-200 px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50"
        >
          Reset to sample data
        </button>
      </section>
    </>
  );
}
