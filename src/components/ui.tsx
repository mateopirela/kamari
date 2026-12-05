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

const MAX_IMAGE_SIDE = 1280;

/** Downscales a photo so phone pictures stay small enough to store and send. */
async function toDataUrl(file: File): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL("image/jpeg", 0.8);
  } catch {
    return null; // Format the browser can't decode (e.g. HEIC outside Safari).
  }
}

export async function readImages(files: Iterable<File>): Promise<string[]> {
  const urls = await Promise.all(
    Array.from(files)
      .filter((f) => f.type.startsWith("image/"))
      .map(toDataUrl),
  );
  return urls.filter((u): u is string => u !== null);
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
    const urls = await readImages(files);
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
