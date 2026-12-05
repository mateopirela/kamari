"use client";

import { BookOpen, FileText, NotebookPen, Search, Trash2, Upload } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { PageHeader, primaryButton } from "@/components/shell";
import { field } from "@/components/ui";
import { CATEGORIES, DOC_KIND_LABEL, type DocKind } from "@/lib/data";
import { useStore } from "@/lib/store";

const KIND_ICON = {
  manual: BookOpen,
  schematic: FileText,
  repair_note: NotebookPen,
};

const TABS: ["" | DocKind, string][] = [
  ["", "All"],
  ["manual", "Manuals"],
  ["schematic", "Schematics"],
  ["repair_note", "Repair notes"],
];

export default function KnowledgePage() {
  const { docs, addDoc, removeDoc, company } = useStore();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"" | DocKind>("");
  const [uploadKind, setUploadKind] = useState<DocKind>("manual");
  const [uploadCategory, setUploadCategory] = useState(CATEGORIES[0]);
  const input = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return docs.filter(
      (d) =>
        (!kind || d.kind === kind) &&
        (!q ||
          [d.title, d.category, d.source].some((s) =>
            s.toLowerCase().includes(q),
          )),
    );
  }, [docs, query, kind]);

  return (
    <>
      <PageHeader
        title="Knowledge base"
        subtitle="Manuals, schematics and your team's repair notes. This is what the agent will draw on."
      />

      <section className="flex flex-wrap items-end gap-3 rounded-xl border border-zinc-200 bg-white p-4">
        <label className="text-xs font-medium text-zinc-500">
          Type
          <select
            className={`${field} mt-1`}
            value={uploadKind}
            onChange={(e) => setUploadKind(e.target.value as DocKind)}
          >
            {Object.entries(DOC_KIND_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs font-medium text-zinc-500">
          Equipment category
          <select
            className={`${field} mt-1`}
            value={uploadCategory}
            onChange={(e) => setUploadCategory(e.target.value)}
          >
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <button onClick={() => input.current?.click()} className={primaryButton}>
          <Upload size={15} />
          Add documents
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept=".pdf,.doc,.docx,.txt,.md,image/*"
          onChange={(e) => {
            for (const f of Array.from(e.target.files ?? []))
              addDoc({
                title: f.name.replace(/\.[^.]+$/, ""),
                kind: uploadKind,
                category: uploadCategory,
                source: company.owner,
              });
            e.target.value = "";
          }}
        />
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-md border border-zinc-200 bg-white p-0.5">
          {TABS.map(([key, label]) => (
            <button
              key={key}
              onClick={() => setKind(key)}
              aria-pressed={kind === key}
              className={`rounded px-2.5 py-1 text-xs font-medium ${
                kind === key ? "bg-zinc-900 text-white" : "text-zinc-500"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="relative ml-auto w-64 max-w-full">
          <Search
            size={15}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
          />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search documents…"
            aria-label="Search documents"
            className={`${field} pl-8`}
          />
        </div>
      </div>

      <div className="overflow-auto rounded-xl border border-zinc-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="bg-zinc-50 text-xs text-zinc-500">
            <tr>
              {["Document", "Type", "Category", "Source", "Added", ""].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((d) => {
              const Icon = KIND_ICON[d.kind];
              return (
                <tr key={d.id} className="border-t border-zinc-100">
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2 font-medium">
                      <Icon size={15} className="shrink-0 text-zinc-400" />
                      {d.title}
                    </div>
                    {d.content && (
                      <p className="mt-1 line-clamp-2 max-w-xl pl-[23px] text-xs text-zinc-500">
                        {d.content}
                      </p>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-zinc-600">
                    {DOC_KIND_LABEL[d.kind]}
                  </td>
                  <td className="px-3 py-2.5 text-zinc-600">{d.category}</td>
                  <td className="px-3 py-2.5 text-zinc-600">{d.source}</td>
                  <td className="px-3 py-2.5 text-xs tabular-nums text-zinc-500">
                    {d.addedAt}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <button
                      onClick={() => removeDoc(d.id)}
                      aria-label={`Remove ${d.title}`}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-red-600"
                    >
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
              );
            })}
            {visible.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-10 text-center text-zinc-400">
                  No documents match.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
