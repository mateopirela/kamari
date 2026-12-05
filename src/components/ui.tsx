"use client";

import { ImagePlus, UserRound } from "lucide-react";
import { useRef, useState } from "react";
import type { Priority, Technician } from "@/lib/data";

export function Avatar({
  tech,
  size = 24,
}: {
  tech: Technician | undefined;
  size?: number;
}) {
  const style = { width: size, height: size, fontSize: size * 0.4 };
  if (!tech)
    return (
      <span
        style={style}
        className="inline-flex shrink-0 items-center justify-center rounded-full border border-dashed border-zinc-300 text-zinc-400"
        title="Unassigned"
      >
        <UserRound size={size * 0.55} />
      </span>
    );
  const initials = tech.name
    .split(" ")
    .map((p) => p[0])
    .join("");
  return (
    <span
      style={style}
      title={tech.name}
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold ${tech.color}`}
    >
      {initials}
    </span>
  );
}

const PRIORITY_STYLE: Record<Priority, string> = {
  low: "bg-zinc-100 text-zinc-600",
  medium: "bg-sky-50 text-sky-700",
  high: "bg-orange-50 text-orange-700",
  urgent: "bg-red-50 text-red-700",
};

export function PriorityBadge({ priority }: { priority: Priority }) {
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] font-medium capitalize ${PRIORITY_STYLE[priority]}`}
    >
      {priority}
    </span>
  );
}

function readFiles(files: FileList | File[]): Promise<string[]> {
  return Promise.all(
    Array.from(files)
      .filter((f) => f.type.startsWith("image/"))
      .map(
        (f) =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(f);
          }),
      ),
  );
}

export function ImageDropzone({
  onImages,
  compact = false,
}: {
  onImages: (urls: string[]) => void;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  const handle = async (files: FileList | null) => {
    if (!files?.length) return;
    const urls = await readFiles(files);
    if (urls.length) onImages(urls);
  };

  return (
    <button
      type="button"
      onClick={() => input.current?.click()}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        handle(e.dataTransfer.files);
      }}
      className={`flex w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed text-zinc-500 transition hover:border-zinc-400 hover:bg-zinc-50 ${
        over ? "border-orange-400 bg-orange-50" : "border-zinc-300"
      } ${compact ? "aspect-square text-[11px]" : "py-6 text-sm"}`}
    >
      <ImagePlus size={compact ? 18 : 22} />
      {compact ? "Add" : "Drop photos here or click to upload"}
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          handle(e.target.files);
          e.target.value = "";
        }}
      />
    </button>
  );
}

export const fieldBase =
  "rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100";

export const field = `w-full ${fieldBase}`;
