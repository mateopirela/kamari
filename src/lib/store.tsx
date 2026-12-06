"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { authHeader, backend } from "./backend";
import {
  AVATAR_COLORS,
  DOCS,
  REPAIRS,
  STATUS_LABEL,
  TECHNICIANS,
  type ActivityEvent,
  type ChatMessage,
  type ColumnKey,
  type EventType,
  type KnowledgeDoc,
  type Repair,
  type Technician,
} from "./data";

interface Company {
  name: string;
  owner: string;
}

interface PhotoRow {
  id: string;
  repair_id: string;
  /** What an <img> shows: a short-lived S3 link, or the inline data URL of an older photo. */
  src: string;
  /** Stored in S3 (so `src` expires) rather than inline in the database. */
  remote: boolean;
  /** When `src` was obtained, epoch ms. */
  at: number;
}

/** S3 links last an hour; ask for new ones well before that. */
const LINK_FRESH_MS = 45 * 60 * 1000;

/** What the database holds, mapped to the app's types. */
interface Data {
  repairs: Repair[];
  technicians: Technician[];
  docs: KnowledgeDoc[];
  chats: Record<string, ChatMessage[]>;
  events: ActivityEvent[]; // newest first
  company: Company;
}

export type NewRepair = Omit<Repair, "id" | "createdAt" | "status">;
export type NewTechnician = Omit<Technician, "id" | "color">;

/**
 * The app's data, loaded from the backend and written through to it.
 *
 * Who did something is recorded by the database from the signed-in user, so
 * the `by` arguments are accepted for older callers and ignored.
 */
interface Store extends Data {
  /** True until the first load finishes. */
  loading: boolean;
  /** The last failed load or save, in plain words. */
  error: string | null;
  dismissError: () => void;
  update: (id: string, patch: Partial<Repair>, by?: string) => void;
  assign: (id: string, techId: string | null, by?: string) => void;
  move: (id: string, column: ColumnKey, by?: string) => void;
  create: (repair: NewRepair, by?: string) => void;
  addNote: (repairId: string, text: string, minutes?: number, by?: string) => void;
  /** Resolves true when the technician was saved. */
  addTechnician: (tech: NewTechnician) => Promise<boolean>;
  addDoc: (doc: Omit<KnowledgeDoc, "id" | "addedAt">) => void;
  /**
   * Stores a file in the knowledge base and reads its text. Resolves with how
   * many pages it has and how many had text, or null when it couldn't be added.
   */
  uploadDoc: (
    file: File,
    doc: Pick<KnowledgeDoc, "title" | "kind" | "category">,
    onProgress?: (fraction: number) => void,
  ) => Promise<{ pages: number; readable: number } | null>;
  /** Opens a document's stored file in a new tab. */
  openDoc: (id: string) => void;
  removeDoc: (id: string) => void;
  addMessage: (repairId: string, message: Omit<ChatMessage, "id">, by?: string) => void;
  /** Marks an agent reply helpful (1) or not (-1); null clears the mark. */
  rateTurn: (turnId: string, rating: 1 | -1 | null) => void;
  setCompany: (patch: Partial<Company>) => void;
  /** Fills an empty workspace with sample technicians, repairs and documents. */
  loadSample: () => Promise<void>;
  // UI state shared across pages
  openId: string | null;
  setOpenId: (id: string | null) => void;
  creating: boolean;
  setCreating: (v: boolean) => void;
  agentRepairId: string | null;
  setAgentRepairId: (id: string | null) => void;
}

type Draft = Pick<ActivityEvent, "type" | "text" | "minutes">;
const draft = (type: EventType, text: string): Draft => ({ type, text });

/* ------------------------------------------------------------------ */
/* What changed: turns an edit into history entries                     */
/* ------------------------------------------------------------------ */

function assignment(
  technicians: Technician[],
  r: Repair,
  techId: string | null,
): [Partial<Repair>, Draft[]] {
  if (techId === r.technicianId) return [{}, []];
  const name = (tid: string | null) =>
    technicians.find((t) => t.id === tid)?.name ?? "someone";
  const patch: Partial<Repair> = {
    technicianId: techId,
    // Coming out of the unassigned pool, a repair starts at "assigned".
    status: techId && !r.technicianId ? "assigned" : r.status,
  };
  if (!techId)
    return [patch, [draft("unassigned", `unassigned it from ${name(r.technicianId)}`)]];
  return [
    patch,
    [
      draft(
        "assigned",
        r.technicianId
          ? `reassigned it from ${name(r.technicianId)} to ${name(techId)}`
          : `assigned to ${name(techId)}`,
      ),
    ],
  ];
}

function diff(r: Repair, patch: Partial<Repair>): Draft[] {
  const drafts: Draft[] = [];
  if (patch.status && patch.status !== r.status)
    drafts.push(
      draft("status", `moved it from ${STATUS_LABEL[r.status]} to ${STATUS_LABEL[patch.status]}`),
    );
  if (patch.priority && patch.priority !== r.priority)
    drafts.push(draft("priority", `changed priority from ${r.priority} to ${patch.priority}`));
  if (patch.dueDate && patch.dueDate !== r.dueDate)
    drafts.push(draft("due", `changed the due date from ${r.dueDate} to ${patch.dueDate}`));
  if (patch.issue !== undefined && patch.issue !== r.issue)
    drafts.push(draft("issue", "edited the reported issue"));
  if (patch.images) {
    const delta = patch.images.length - r.images.length;
    const n = Math.abs(delta);
    if (delta !== 0)
      drafts.push(
        draft("photo", `${delta > 0 ? "added" : "removed"} ${n} photo${n === 1 ? "" : "s"}`),
      );
  }
  return drafts;
}

/* ------------------------------------------------------------------ */
/* Database rows <-> app types                                          */
/* ------------------------------------------------------------------ */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped Data API rows */
type Row = Record<string, any>;

const toTechnician = (r: Row): Technician => ({
  id: r.id,
  name: r.name,
  email: r.email ?? undefined,
  role: r.role,
  specialties: r.specialties ?? [],
  availability: r.availability,
  capacity: r.capacity,
  color: r.color,
});

const toRepair = (r: Row, photos: PhotoRow[]): Repair => ({
  id: r.id,
  device: r.device,
  category: r.category,
  customer: r.customer,
  issue: r.issue,
  priority: r.priority,
  status: r.status,
  technicianId: r.technician_id,
  dueDate: r.due_date,
  createdAt: r.created_at,
  images: photos.filter((p) => p.repair_id === r.id).map((p) => p.src),
});

const toEvent = (r: Row): ActivityEvent => ({
  id: r.id,
  repairId: r.repair_id,
  at: Date.parse(r.at),
  actor: r.actor,
  type: r.type,
  text: r.text,
  ...(r.minutes ? { minutes: r.minutes } : {}),
});

const toDoc = (r: Row): KnowledgeDoc => ({
  id: r.id,
  title: r.title,
  kind: r.kind,
  category: r.category,
  source: r.source,
  addedAt: r.added_at,
  ...(r.content ? { content: r.content } : {}),
  ...(r.s3_key ? { fileName: r.file_name ?? "document" } : {}),
  ...(r.page_count != null ? { pageCount: r.page_count } : {}),
});

const REPAIR_COLUMNS: Partial<Record<keyof Repair, string>> = {
  device: "device",
  category: "category",
  customer: "customer",
  issue: "issue",
  priority: "priority",
  status: "status",
  technicianId: "technician_id",
  dueDate: "due_date",
};

function repairColumns(patch: Partial<Repair>): Row {
  const row: Row = {};
  for (const [key, column] of Object.entries(REPAIR_COLUMNS))
    if (key in patch) row[column] = patch[key as keyof Repair];
  return row;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

class SaveError extends Error {}

/** Keep in step with MAX_DOC_BYTES and PART_BYTES in docs-server.ts. */
const MAX_DOC_BYTES = 40 * 1024 * 1024;
const DOC_PART_BYTES = 4 * 1024 * 1024;

/** Unwraps a Data API result, turning its error into a thrown SaveError. */
function ok<T>(result: { data: T; error: { message: string } | null }, what: string): T {
  if (result.error) {
    console.error(what, result.error);
    throw new SaveError(`Couldn't ${what}. Check your connection and try again.`);
  }
  return result.data;
}

interface Raw {
  technicians: Technician[];
  repairRows: Row[];
  photos: PhotoRow[];
  events: ActivityEvent[];
  docs: KnowledgeDoc[];
  chats: Record<string, ChatMessage[]>;
  company: Company;
}

const EMPTY: Raw = {
  technicians: [],
  repairRows: [],
  photos: [],
  events: [],
  docs: [],
  chats: {},
  company: { name: "", owner: "" },
};

/** Loads everything. Photo data is fetched only for photos not held yet. */
async function fetchAll(known: PhotoRow[]): Promise<Raw> {
  const b = backend();
  const [techs, repairs, events, docs, chats, company, photoIds] = await Promise.all([
    b.from("technicians").select("*").order("created_at"),
    b
      .from("repairs")
      .select("*")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false }),
    b.from("events").select("*").order("at", { ascending: false }).limit(2000),
    b.from("docs").select("*").order("added_at", { ascending: false }),
    b.from("chat_messages").select("*").order("created_at"),
    b.from("company").select("name, owner_name").single(),
    b.from("repair_photos").select("id, repair_id, s3_key").order("created_at"),
  ]);
  // Ratings are an extra: the chat still loads if they can't be read.
  const rated = await b.from("agent_turns").select("id, rating").not("rating", "is", null);
  const ratings = new Map(((rated.data as Row[] | null) ?? []).map((t) => [t.id, t.rating]));

  const ids = ok(photoIds, "load photos") as Row[];
  const now = Date.now();
  const have = new Map(
    known.filter((p) => !p.remote || now - p.at < LINK_FRESH_MS).map((p) => [p.id, p]),
  );
  const missing = ids.filter((p) => !have.has(p.id));

  const inline = missing.filter((p) => !p.s3_key).map((p) => p.id);
  if (inline.length) {
    const rows = ok(
      await b.from("repair_photos").select("id, repair_id, data_url").in("id", inline),
      "load photos",
    ) as Row[];
    for (const p of rows)
      have.set(p.id, { id: p.id, repair_id: p.repair_id, src: p.data_url, remote: false, at: now });
  }

  const remote = missing.filter((p) => p.s3_key);
  if (remote.length) {
    const res = await fetch("/api/photos/urls", {
      method: "POST",
      headers: { ...(await authHeader()), "content-type": "application/json" },
      body: JSON.stringify({ ids: remote.map((p) => p.id) }),
    });
    if (!res.ok) throw new SaveError("Couldn't load photos. Check your connection and try again.");
    const { urls } = (await res.json()) as { urls: Record<string, string> };
    for (const p of remote)
      if (urls[p.id])
        have.set(p.id, { id: p.id, repair_id: p.repair_id, src: urls[p.id], remote: true, at: now });
  }

  const byRepair: Record<string, ChatMessage[]> = {};
  for (const m of ok(chats, "load conversations") as Row[])
    (byRepair[m.repair_id] ??= []).push({
      id: m.id,
      role: m.role,
      text: m.text,
      ...(m.images?.length ? { images: m.images } : {}),
      ...(m.sources?.length ? { sources: m.sources } : {}),
      ...(m.turn_id ? { turnId: m.turn_id } : {}),
      ...(ratings.has(m.turn_id) ? { rating: ratings.get(m.turn_id) } : {}),
    });

  const co = ok(company, "load the company profile") as Row;
  return {
    technicians: (ok(techs, "load technicians") as Row[]).map(toTechnician),
    repairRows: ok(repairs, "load repairs") as Row[],
    photos: ids.flatMap((p) => have.get(p.id) ?? []),
    events: (ok(events, "load history") as Row[]).map(toEvent),
    docs: (ok(docs, "load documents") as Row[]).map(toDoc),
    chats: byRepair,
    company: { name: co.name, owner: co.owner_name },
  };
}

const REFRESH_MS = 20_000;
const Ctx = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [raw, setRaw] = useState<Raw>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [agentRepairId, setAgentRepairId] = useState<string | null>(null);

  const repairs = useMemo(
    () => raw.repairRows.map((r) => toRepair(r, raw.photos)),
    [raw.repairRows, raw.photos],
  );

  // Latest state for the async actions below, which outlive a render.
  const latest = useRef({ raw, repairs });
  useEffect(() => {
    latest.current = { raw, repairs };
  }, [raw, repairs]);

  const loadSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await fetchAll(latest.current.raw.photos);
      // A newer load (or a save's own reload) started meanwhile: drop this one.
      if (seq === loadSeq.current) setRaw(next);
    } catch (e) {
      if (seq === loadSeq.current)
        setError(e instanceof SaveError ? e.message : "Couldn't load the latest data.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, REFRESH_MS);
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const actions = useMemo(() => {
    /** Runs a save, reports a failure in plain words, then reloads either way. */
    const save = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (e) {
        setError(
          e instanceof SaveError ? e.message : "Something went wrong saving that change.",
        );
      }
      await refresh();
    };

    const logEvents = async (repairId: string, drafts: Draft[]) => {
      if (drafts.length === 0) return;
      ok(
        await backend()
          .from("events")
          .insert(
            drafts.map((d) => ({
              repair_id: repairId,
              type: d.type,
              text: d.text,
              ...(d.minutes ? { minutes: d.minutes } : {}),
            })),
          ),
        "record the history entry",
      );
    };

    /** Shows a repair change at once; the save that follows confirms or reverts it. */
    const optimistic = (id: string, columns: Row) =>
      setRaw((r) => ({
        ...r,
        repairRows: r.repairRows.map((row) => (row.id === id ? { ...row, ...columns } : row)),
      }));

    const writeRepair = async (id: string, patch: Partial<Repair>) => {
      const columns = repairColumns(patch);
      if (Object.keys(columns).length === 0) return;
      optimistic(id, columns);
      const rows = ok(
        await backend().from("repairs").update(columns).eq("id", id).select("id"),
        "save the repair",
      ) as Row[];
      // Row level security hides repairs the user may not change.
      if (rows.length === 0)
        throw new SaveError("You can only change repairs assigned to you.");
    };

    /** Stores one photo in S3, or inline in the database where S3 isn't set up. */
    const uploadPhoto = async (repairId: string, dataUrl: string) => {
      const res = await fetch("/api/photos", {
        method: "POST",
        headers: { ...(await authHeader()), "content-type": "application/json" },
        body: JSON.stringify({ repairId, dataUrl }),
      });
      if (res.ok) return;
      const code = ((await res.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;
      if (code === "not_configured") {
        ok(
          await backend().from("repair_photos").insert({ repair_id: repairId, data_url: dataUrl }),
          "save the photo",
        );
        return;
      }
      throw new SaveError(
        code === "forbidden"
          ? "You can only add photos to repairs assigned to you."
          : "Couldn't save the photo. Check your connection and try again.",
      );
    };

    const removePhoto = async (photo: PhotoRow) => {
      const res = await fetch(`/api/photos?id=${encodeURIComponent(photo.id)}`, {
        method: "DELETE",
        headers: await authHeader(),
      });
      if (!res.ok)
        throw new SaveError(
          res.status === 403
            ? "Only the owner can remove photos."
            : "Couldn't remove the photo. Check your connection and try again.",
        );
    };

    const writePhotos = async (repair: Repair, images: string[]) => {
      const mine = latest.current.raw.photos.filter((p) => p.repair_id === repair.id);
      const keep = new Set(images);
      const had = new Set(mine.map((p) => p.src));
      // Anything not already on the repair is a new photo, still a data URL.
      for (const dataUrl of images.filter((src) => !had.has(src)))
        await uploadPhoto(repair.id, dataUrl);
      for (const photo of mine.filter((p) => !keep.has(p.src))) await removePhoto(photo);
    };

    const find = (id: string) => latest.current.repairs.find((r) => r.id === id);

    /**
     * Once a repair is finished, asks the server to log its conversation in the
     * eval format (conversation_logs). Fire and forget: the log is a by-product
     * and must never hold up or undo marking the repair done.
     */
    const requestLog = (id: string) =>
      void (async () => {
        try {
          await fetch("/api/conversation-log", {
            method: "POST",
            headers: { ...(await authHeader()), "content-type": "application/json" },
            body: JSON.stringify({ repairId: id }),
          });
        } catch (e) {
          console.warn("Conversation log was not requested", e);
        }
      })();
    const logIfFinished = (id: string, before: Repair, patch: Partial<Repair>) => {
      if (patch.status === "done" && before.status !== "done") requestLog(id);
    };

    return {
      update: (id: string, patch: Partial<Repair>) =>
        save(async () => {
          const repair = find(id);
          if (!repair) return;
          const drafts = diff(repair, patch);
          await writeRepair(id, patch);
          if (patch.images) await writePhotos(repair, patch.images);
          await logEvents(id, drafts);
          logIfFinished(id, repair, patch);
        }),

      assign: (id: string, techId: string | null) =>
        save(async () => {
          const repair = find(id);
          if (!repair) return;
          const [patch, drafts] = assignment(latest.current.raw.technicians, repair, techId);
          await writeRepair(id, patch);
          await logEvents(id, drafts);
        }),

      move: (id: string, column: ColumnKey) =>
        save(async () => {
          const repair = find(id);
          if (!repair) return;
          let patch: Partial<Repair>;
          let drafts: Draft[];
          if (column === "unassigned")
            [patch, drafts] = assignment(latest.current.raw.technicians, repair, null);
          // Status columns only apply once someone owns the repair.
          else if (!repair.technicianId) return;
          else {
            patch = { status: column };
            drafts = diff(repair, patch);
          }
          await writeRepair(id, patch);
          await logEvents(id, drafts);
          logIfFinished(id, repair, patch);
        }),

      create: (repair: NewRepair) =>
        save(async () => {
          const { images, ...fields } = repair;
          const rows = ok(
            await backend().from("repairs").insert(repairColumns(fields)).select("id"),
            "create the repair",
          ) as Row[];
          const id = rows[0]?.id as string | undefined;
          if (!id) throw new SaveError("Only the owner can create repairs.");
          for (const dataUrl of images) await uploadPhoto(id, dataUrl);
          const tech = latest.current.raw.technicians.find(
            (t) => t.id === repair.technicianId,
          );
          const n = images.length;
          await logEvents(id, [
            draft("created", "created the repair"),
            ...(tech ? [draft("assigned", `assigned to ${tech.name}`)] : []),
            ...(n ? [draft("photo", `added ${n} photo${n === 1 ? "" : "s"}`)] : []),
          ]);
        }),

      addNote: (repairId: string, text: string, minutes?: number) =>
        save(() => logEvents(repairId, [{ type: "note", text, minutes }])),

      addTechnician: async (tech: NewTechnician) => {
        let saved = false;
        await save(async () => {
          const result = await backend()
            .from("technicians")
            .insert({
              name: tech.name,
              email: tech.email || null,
              role: tech.role,
              specialties: tech.specialties,
              availability: tech.availability,
              capacity: tech.capacity,
              color:
                AVATAR_COLORS[latest.current.raw.technicians.length % AVATAR_COLORS.length],
            });
          if (result.error?.code === "WRITE_CONFLICT")
            throw new SaveError("Someone on the team already uses that email.");
          ok(result, "add the technician");
          saved = true;
        });
        return saved;
      },

      addDoc: (doc: Omit<KnowledgeDoc, "id" | "addedAt">) =>
        save(async () => {
          ok(
            await backend()
              .from("docs")
              .insert({
                title: doc.title,
                kind: doc.kind,
                category: doc.category,
                content: doc.content ?? null,
              }),
            "add the document",
          );
        }),

      uploadDoc: async (
        file: File,
        doc: Pick<KnowledgeDoc, "title" | "kind" | "category">,
        onProgress?: (fraction: number) => void,
      ) => {
        let result: { pages: number; readable: number } | null = null;
        await save(async () => {
          if (file.size > MAX_DOC_BYTES)
            throw new SaveError(`"${file.name}" is over 40 MB, too large to add.`);
          const failed = async (res: Response) => {
            const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
            return new SaveError(body.error?.message ?? `Couldn't add "${file.name}".`);
          };
          // In pieces: one request can carry at most 6 MB.
          const upload = crypto.randomUUID();
          const parts = Math.max(1, Math.ceil(file.size / DOC_PART_BYTES));
          for (let i = 0; i < parts; i++) {
            const res = await fetch(`/api/docs/uploads?upload=${upload}&part=${i + 1}`, {
              method: "PUT",
              headers: { ...(await authHeader()), "content-type": "application/octet-stream" },
              body: file.slice(i * DOC_PART_BYTES, (i + 1) * DOC_PART_BYTES),
            });
            if (!res.ok) throw await failed(res);
            onProgress?.((i + 1) / (parts + 1));
          }
          const res = await fetch("/api/docs", {
            method: "POST",
            headers: { ...(await authHeader()), "content-type": "application/json" },
            body: JSON.stringify({ upload, fileName: file.name, contentType: file.type, ...doc }),
          });
          if (!res.ok) throw await failed(res);
          result = (await res.json()) as { pages: number; readable: number };
          onProgress?.(1);
        });
        return result;
      },

      openDoc: (id: string) => {
        // Opened before the link is known, so the browser doesn't block the tab.
        const tab = window.open("", "_blank");
        void (async () => {
          const res = await fetch("/api/docs/url", {
            method: "POST",
            headers: { ...(await authHeader()), "content-type": "application/json" },
            body: JSON.stringify({ id }),
          }).catch(() => null);
          const url = res?.ok ? ((await res.json()) as { url?: string }).url : undefined;
          if (url && tab) tab.location.href = url;
          else {
            tab?.close();
            setError("Couldn't open that document. Try again.");
          }
        })();
      },

      // Through the server, which also removes the stored file.
      removeDoc: (id: string) =>
        save(async () => {
          const res = await fetch(`/api/docs?id=${id}`, {
            method: "DELETE",
            headers: await authHeader(),
          });
          if (res.status === 403) throw new SaveError("Only the owner can remove documents.");
          if (!res.ok)
            throw new SaveError("Couldn't remove the document. Check your connection and try again.");
        }),

      addMessage: (repairId: string, message: Omit<ChatMessage, "id">) =>
        save(async () => {
          ok(
            await backend()
              .from("chat_messages")
              .insert({
                repair_id: repairId,
                role: message.role,
                text: message.text,
                images: message.images ?? [],
                sources: message.sources ?? [],
                ...(message.turnId ? { turn_id: message.turnId } : {}),
              }),
            "save the message",
          );
          // A technician's question is also part of the repair's history.
          if (message.role === "user")
            await logEvents(repairId, [
              draft(
                "agent",
                message.text
                  ? `asked the agent: "${message.text.length > 90 ? `${message.text.slice(0, 90)}…` : message.text}"`
                  : "sent photos to the agent",
              ),
            ]);
        }),

      rateTurn: (turnId: string, rating: 1 | -1 | null) => {
        // Shown at once; the save that follows confirms or reverts it.
        setRaw((r) => ({
          ...r,
          chats: Object.fromEntries(
            Object.entries(r.chats).map(([id, list]) => [
              id,
              list.map((m) => (m.turnId === turnId ? { ...m, rating: rating ?? undefined } : m)),
            ]),
          ),
        }));
        return save(async () => {
          const rows = ok(
            await backend().from("agent_turns").update({ rating }).eq("id", turnId).select("id"),
            "save your rating",
          ) as Row[];
          // Row level security lets only the person who asked rate a reply.
          if (rows.length === 0) throw new SaveError("You can only rate replies to your own questions.");
          // A finished repair's conversation is already logged: bring its ratings up to date.
          const repairId = Object.entries(latest.current.raw.chats).find(([, list]) =>
            list.some((m) => m.turnId === turnId),
          )?.[0];
          if (repairId && find(repairId)?.status === "done") requestLog(repairId);
        });
      },

      setCompany: (patch: Partial<Company>) =>
        save(async () => {
          const columns: Row = {};
          if (patch.name !== undefined) columns.name = patch.name;
          if (patch.owner !== undefined) columns.owner_name = patch.owner;
          ok(
            await backend().from("company").update(columns).eq("id", true),
            "save the company profile",
          );
        }),

      loadSample: () =>
        save(async () => {
          const b = backend();
          const techs = ok(
            await b
              .from("technicians")
              .insert(
                TECHNICIANS.map((t) => ({
                  name: t.name,
                  role: t.role,
                  specialties: t.specialties,
                  availability: t.availability,
                  capacity: t.capacity,
                  color: t.color,
                })),
              )
              .select("id, name"),
            "add the sample technicians",
          ) as Row[];
          const techId = (sampleId: string | null) => {
            const name = TECHNICIANS.find((t) => t.id === sampleId)?.name;
            return techs.find((t) => t.name === name)?.id ?? null;
          };
          const created = ok(
            await b
              .from("repairs")
              .insert(
                // Oldest first, so the newest sample gets the highest number.
                [...REPAIRS].reverse().map((r) => ({
                  ...repairColumns(r),
                  technician_id: techId(r.technicianId),
                })),
              )
              .select("id"),
            "add the sample repairs",
          ) as Row[];
          ok(
            await b.from("events").insert(
              created.map((r) => ({
                repair_id: r.id,
                type: "created",
                text: "created the repair (sample data)",
              })),
            ),
            "record the history entries",
          );
          ok(
            await b.from("docs").insert(
              DOCS.map((d) => ({
                title: d.title,
                kind: d.kind,
                category: d.category,
                content: d.content ?? null,
              })),
            ),
            "add the sample documents",
          );
        }),
    };
  }, [refresh]);

  const value: Store = {
    repairs,
    technicians: raw.technicians,
    docs: raw.docs,
    chats: raw.chats,
    events: raw.events,
    company: raw.company,
    loading,
    error,
    dismissError: () => setError(null),
    ...actions,
    openId,
    setOpenId,
    creating,
    setCreating,
    agentRepairId,
    setAgentRepairId,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore() {
  const store = useContext(Ctx);
  if (!store) throw new Error("useStore must be used inside StoreProvider");
  return store;
}
