"use client";

import {
  createContext,
  useCallback,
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
  TECHNICIANS,
  type ChatMessage,
  type ColumnKey,
  type KnowledgeDoc,
  type Repair,
  type Technician,
} from "./data";

const KEY = "kamari:v1";

interface Company {
  name: string;
  owner: string;
}

interface Data {
  repairs: Repair[];
  technicians: Technician[];
  docs: KnowledgeDoc[];
  chats: Record<string, ChatMessage[]>;
  company: Company;
}

export type NewRepair = Omit<Repair, "id" | "createdAt" | "status">;
export type NewTechnician = Omit<Technician, "id" | "color">;

interface Store extends Data {
  update: (id: string, patch: Partial<Repair>) => void;
  assign: (id: string, techId: string | null) => void;
  move: (id: string, column: ColumnKey) => void;
  create: (repair: NewRepair) => void;
  addTechnician: (tech: NewTechnician) => void;
  addDoc: (doc: Omit<KnowledgeDoc, "id" | "addedAt">) => void;
  removeDoc: (id: string) => void;
  addMessage: (repairId: string, message: Omit<ChatMessage, "id">) => void;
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

const seed = (): Data => ({
  repairs: REPAIRS,
  technicians: TECHNICIANS,
  docs: DOCS,
  chats: {},
  company: { name: "Kamari Repair Co.", owner: "Mateo" },
});

function load(): Data {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...seed(), ...JSON.parse(raw) };
  } catch {
    // Corrupt or unavailable storage: fall back to seed data.
  }
  return seed();
}

const today = () => new Date().toISOString().slice(0, 10);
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

  const mapRepair = useCallback(
    (id: string, fn: (r: Repair) => Repair) =>
      setData((d) => ({
        ...d,
        repairs: d.repairs.map((r) => (r.id === id ? fn(r) : r)),
      })),
    [],
  );

  const actions = useMemo(
    () => ({
      update: (id: string, patch: Partial<Repair>) =>
        mapRepair(id, (r) => ({ ...r, ...patch })),
      assign: (id: string, techId: string | null) =>
        mapRepair(id, (r) => ({
          ...r,
          technicianId: techId,
          // Coming out of the unassigned pool, a repair starts at "assigned".
          status: techId && !r.technicianId ? "assigned" : r.status,
        })),
      move: (id: string, column: ColumnKey) =>
        mapRepair(id, (r) => {
          if (column === "unassigned") return { ...r, technicianId: null };
          // Status columns only apply once someone owns the repair.
          return r.technicianId ? { ...r, status: column } : r;
        }),
      create: (repair: NewRepair) =>
        setData((d) => {
          const next =
            Math.max(1000, ...d.repairs.map((r) => Number(r.id.split("-")[1]))) + 1;
          return {
            ...d,
            repairs: [
              { ...repair, id: `RP-${next}`, status: "assigned", createdAt: today() },
              ...d.repairs,
            ],
          };
        }),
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
      addMessage: (repairId: string, message: Omit<ChatMessage, "id">) =>
        setData((d) => ({
          ...d,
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
    [mapRepair],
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
