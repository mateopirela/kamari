"use client";

import { useState } from "react";
import { PageHeader, primaryButton } from "@/components/shell";
import { field } from "@/components/ui";
import { useStore } from "@/lib/store";

export default function SettingsView() {
  const { company, setCompany, loadSample, repairs, technicians, docs } =
    useStore();
  const [name, setName] = useState(company.name);
  const [owner, setOwner] = useState(company.owner);
  const [loadingSample, setLoadingSample] = useState(false);
  const label = "block text-xs font-medium text-zinc-500";
  const dirty = name !== company.name || owner !== company.owner;
  const empty = repairs.length === 0 && technicians.length === 0;

  return (
    <>
      <PageHeader title="Settings" subtitle="Company profile and workspace data." />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setCompany({ name: name.trim(), owner: owner.trim() });
        }}
        className="max-w-xl rounded-xl border border-zinc-200 bg-white p-5"
      >
        <h2 className="text-sm font-semibold">Company</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={label}>
            Company name
            <input
              required
              className={`${field} mt-1`}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className={label}>
            Owner name
            <input
              required
              className={`${field} mt-1`}
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
            />
          </label>
        </div>
        <p className="mt-2 text-xs text-zinc-500">
          The owner name is what the repair history shows for your actions.
        </p>
        <button type="submit" disabled={!dirty} className={`${primaryButton} mt-3`}>
          Save
        </button>
      </form>

      <section className="max-w-xl rounded-xl border border-zinc-200 bg-white p-5">
        <h2 className="text-sm font-semibold">Workspace data</h2>
        <p className="mt-1 text-sm text-zinc-600">
          {repairs.length} repairs, {technicians.length} technicians,{" "}
          {docs.length} documents, shared with everyone on the team.
        </p>
        {empty && (
          <>
            <p className="mt-3 text-sm text-zinc-600">
              Starting empty? Load sample technicians, repairs and documents to
              try things out.
            </p>
            <button
              disabled={loadingSample}
              onClick={async () => {
                setLoadingSample(true);
                await loadSample();
                setLoadingSample(false);
              }}
              className="mt-3 rounded-md border border-zinc-200 px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-40"
            >
              {loadingSample ? "Loading sample data…" : "Load sample data"}
            </button>
          </>
        )}
      </section>
    </>
  );
}
