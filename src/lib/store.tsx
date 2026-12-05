"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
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

const KEY = "kamari:v1";
const DEFAULT_OWNER = "Mateo";

interface Company {
  name: string;
  owner: string;
}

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
 * Every repair mutation takes an optional `by`: the name of the person acting.
 * It defaults to the owner. Until there is real sign-in, screens pass the
 * technician's name when the action happens in that technician's workspace.
 */
interface Store extends Data {
  update: (id: string, patch: Partial<Repair>, by?: string) => void;
  assign: (id: string, techId: string | null, by?: string) => void;
  move: (id: string, column: ColumnKey, by?: string) => void;
  create: (repair: NewRepair, by?: string) => void;
  addNote: (repairId: string, text: string, minutes?: number, by?: string) => void;
  addTechnician: (tech: NewTechnician) => void;
  addDoc: (doc: Omit<KnowledgeDoc, "id" | "addedAt">) => void;
  removeDoc: (id: string) => void;
  /** A technician's question is also recorded in the repair's history. */
  addMessage: (repairId: string, message: Omit<ChatMessage, "id">, by?: string) => void;
  setCompany: (patch: Partial<Company>) => void;
  reset: () => void;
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

function seedEvents(): ActivityEvent[] {
  const now = Date.now();
  return REPAIRS.flatMap((r) => {
    const at = Math.min(new Date(`${r.createdAt}T09:00:00`).getTime(), now - 3600e3);
    const tech = TECHNICIANS.find((t) => t.id === r.technicianId);
    const events: ActivityEvent[] = [
      { id: `${r.id}-created`, repairId: r.id, at, actor: DEFAULT_OWNER, type: "created", text: "created the repair" },
    ];
    if (tech)
      events.push({
        id: `${r.id}-assigned`,
        repairId: r.id,
        at: at + 30 * 60e3,
        actor: DEFAULT_OWNER,
        type: "assigned",
        text: `assigned to ${tech.name}`,
      });
    return events;
  }).sort((a, b) => b.at - a.at);
}

const seed = (): Data => ({
  repairs: REPAIRS,
  technicians: TECHNICIANS,
  docs: DOCS,
  chats: {},
  events: seedEvents(),
  company: { name: "Kamari Repair Co.", owner: DEFAULT_OWNER },
});

function load(): Data {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const data: Data = { ...seed(), ...JSON.parse(raw) };
      // Sample documents saved before note text existed pick it up from the seed.
      data.docs = data.docs.map((d) =>
        d.content ? d : { ...d, content: DOCS.find((x) => x.id === d.id)?.content },
      );
      return data;
    }
  } catch {
    // Corrupt or unavailable storage: fall back to seed data.
  }
  return seed();
}

const today = () => new Date().toISOString().slice(0, 10);

/** Prepends events for one repair, stamped with the actor and current time. */
function withEvents(d: Data, repairId: string, by: string | undefined, drafts: Draft[]) {
  if (drafts.length === 0) return d.events;
  const at = Date.now();
  const actor = by ?? d.company.owner;
  return [
    ...drafts.map((e) => ({ ...e, id: crypto.randomUUID(), repairId, at, actor })),
    ...d.events,
  ];
}

/** Applies a change to one repair and records what changed. */
function mutate(
  d: Data,
  id: string,
  by: string | undefined,
  fn: (r: Repair) => [Repair, Draft[]],
): Data {
  const current = d.repairs.find((r) => r.id === id);
  if (!current) return d;
  const [next, drafts] = fn(current);
  return {
    ...d,
    repairs: d.repairs.map((r) => (r.id === id ? next : r)),
    events: withEvents(d, id, by, drafts),
  };
}

function assignment(d: Data, r: Repair, techId: string | null): [Repair, Draft[]] {
  if (techId === r.technicianId) return [r, []];
  const name = (tid: string | null) =>
    d.technicians.find((t) => t.id === tid)?.name ?? "someone";
  const next: Repair = {
    ...r,
    technicianId: techId,
    // Coming out of the unassigned pool, a repair starts at "assigned".
    status: techId && !r.technicianId ? "assigned" : r.status,
  };
  if (!techId)
    return [next, [draft("unassigned", `unassigned it from ${name(r.technicianId)}`)]];
  return [
    next,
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

const Ctx = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  // Rendered in the browser only (see AppShell), so reading storage here is safe.
  const [data, setData] = useState<Data>(load);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [agentRepairId, setAgentRepairId] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch {
      // Quota exceeded (large photos): keep working in memory.
    }
  }, [data]);

  const actions = useMemo(
    () => ({
      update: (id: string, patch: Partial<Repair>, by?: string) =>
        setData((d) => mutate(d, id, by, (r) => [{ ...r, ...patch }, diff(r, patch)])),
      assign: (id: string, techId: string | null, by?: string) =>
        setData((d) => mutate(d, id, by, (r) => assignment(d, r, techId))),
      move: (id: string, column: ColumnKey, by?: string) =>
        setData((d) =>
          mutate(d, id, by, (r) => {
            if (column === "unassigned") return assignment(d, r, null);
            // Status columns only apply once someone owns the repair.
            if (!r.technicianId) return [r, []];
            return [{ ...r, status: column }, diff(r, { status: column })];
          }),
        ),
      create: (repair: NewRepair, by?: string) =>
        setData((d) => {
          const next =
            Math.max(1000, ...d.repairs.map((r) => Number(r.id.split("-")[1]))) + 1;
          const id = `RP-${next}`;
          const tech = d.technicians.find((t) => t.id === repair.technicianId);
          const drafts = [draft("created", "created the repair")];
          const photos = repair.images.length;
          if (photos)
            drafts.unshift(draft("photo", `added ${photos} photo${photos === 1 ? "" : "s"}`));
          if (tech) drafts.unshift(draft("assigned", `assigned to ${tech.name}`));
          return {
            ...d,
            repairs: [
              { ...repair, id, status: "assigned", createdAt: today() },
              ...d.repairs,
            ],
            events: withEvents(d, id, by, drafts),
          };
        }),
      addNote: (repairId: string, text: string, minutes?: number, by?: string) =>
        setData((d) => ({
          ...d,
          events: withEvents(d, repairId, by, [
            { type: "note", text, ...(minutes ? { minutes } : {}) },
          ]),
        })),
      addTechnician: (tech: NewTechnician) =>
        setData((d) => ({
          ...d,
          technicians: [
            ...d.technicians,
            {
              ...tech,
              id: crypto.randomUUID(),
              color: AVATAR_COLORS[d.technicians.length % AVATAR_COLORS.length],
            },
          ],
        })),
      addDoc: (doc: Omit<KnowledgeDoc, "id" | "addedAt">) =>
        setData((d) => ({
          ...d,
          docs: [{ ...doc, id: crypto.randomUUID(), addedAt: today() }, ...d.docs],
        })),
      removeDoc: (id: string) =>
        setData((d) => ({ ...d, docs: d.docs.filter((x) => x.id !== id) })),
      addMessage: (repairId: string, message: Omit<ChatMessage, "id">, by?: string) =>
        setData((d) => ({
          ...d,
          events:
            message.role === "user"
              ? withEvents(d, repairId, by, [
                  draft(
                    "agent",
                    message.text
                      ? `asked the agent: "${message.text.length > 90 ? `${message.text.slice(0, 90)}…` : message.text}"`
                      : "sent photos to the agent",
                  ),
                ])
              : d.events,
          chats: {
            ...d.chats,
            [repairId]: [
              ...(d.chats[repairId] ?? []),
              { ...message, id: crypto.randomUUID() },
            ],
          },
        })),
      setCompany: (patch: Partial<Company>) =>
        setData((d) => ({ ...d, company: { ...d.company, ...patch } })),
      reset: () => setData(seed()),
    }),
    [],
  );

  const value: Store = {
    ...data,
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
