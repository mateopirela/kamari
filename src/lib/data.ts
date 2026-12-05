export type Priority = "low" | "medium" | "high" | "urgent";
export type Status = "assigned" | "in_progress" | "waiting_parts" | "done";
export type ColumnKey = "unassigned" | Status;

export interface Technician {
  id: string;
  name: string;
  /** Where their invite goes, and the Google account they will sign in with. */
  email?: string;
  role: string;
  specialties: string[];
  availability: "available" | "busy" | "off";
  capacity: number; // max concurrent repairs
  color: string; // tailwind classes for the avatar
}

export interface Repair {
  id: string;
  device: string;
  category: string;
  customer: string;
  issue: string;
  priority: Priority;
  status: Status;
  technicianId: string | null;
  dueDate: string; // YYYY-MM-DD
  createdAt: string; // YYYY-MM-DD
  images: string[]; // data URLs
}

export const COLUMNS: { key: ColumnKey; label: string; dot: string }[] = [
  { key: "unassigned", label: "Unassigned", dot: "bg-zinc-400" },
  { key: "assigned", label: "Assigned", dot: "bg-sky-500" },
  { key: "in_progress", label: "In progress", dot: "bg-amber-500" },
  { key: "waiting_parts", label: "Waiting on parts", dot: "bg-violet-500" },
  { key: "done", label: "Done", dot: "bg-emerald-500" },
];

export const STATUS_LABEL: Record<Status, string> = {
  assigned: "Assigned",
  in_progress: "In progress",
  waiting_parts: "Waiting on parts",
  done: "Done",
};

export const PRIORITIES: Priority[] = ["low", "medium", "high", "urgent"];

export const CATEGORIES = [
  "Oven",
  "Refrigeration",
  "Ice machine",
  "Fryer",
  "Dishwasher",
  "Control board",
  "Other",
];

export const columnOf = (r: Repair): ColumnKey =>
  r.technicianId ? r.status : "unassigned";

const day = (offset: number) =>
  new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);

export function dueInfo(dueDate: string) {
  const diff = Math.round(
    (new Date(dueDate).getTime() - new Date(day(0)).getTime()) / 864e5,
  );
  if (diff < 0) return { text: `${-diff}d overdue`, overdue: true };
  if (diff === 0) return { text: "Due today", overdue: false };
  if (diff === 1) return { text: "Due tomorrow", overdue: false };
  return { text: `Due in ${diff}d`, overdue: false };
}

export const TECHNICIANS: Technician[] = [
  {
    id: "t1",
    name: "Ana Morales",
    role: "Senior technician",
    specialties: ["Ovens", "Control boards"],
    availability: "available",
    capacity: 5,
    color: "bg-sky-100 text-sky-700",
  },
  {
    id: "t2",
    name: "David Chen",
    role: "Technician",
    specialties: ["Refrigeration", "Ice machines"],
    availability: "busy",
    capacity: 4,
    color: "bg-amber-100 text-amber-700",
  },
  {
    id: "t3",
    name: "Luis Herrera",
    role: "Technician",
    specialties: ["Fryers", "Dishwashers"],
    availability: "available",
    capacity: 4,
    color: "bg-emerald-100 text-emerald-700",
  },
  {
    id: "t4",
    name: "Priya Nair",
    role: "Apprentice",
    specialties: ["Diagnostics"],
    availability: "off",
    capacity: 2,
    color: "bg-violet-100 text-violet-700",
  },
];

export const REPAIRS: Repair[] = [
  {
    id: "RP-1048",
    device: "Rational iCombi Pro 10-1/1",
    category: "Oven",
    customer: "Bistro Verde",
    issue: "Service 34 error on startup, steam generator not heating.",
    priority: "urgent",
    status: "assigned",
    technicianId: null,
    dueDate: day(1),
    createdAt: day(0),
    images: [],
  },
  {
    id: "RP-1047",
    device: "Manitowoc Indigo NXT ice machine",
    category: "Ice machine",
    customer: "Harbor Hotel",
    issue: "Long harvest cycles, thin ice. Suspect water level probe.",
    priority: "high",
    status: "assigned",
    technicianId: null,
    dueDate: day(2),
    createdAt: day(0),
    images: [],
  },
  {
    id: "RP-1046",
    device: "Hobart AM15 dishwasher",
    category: "Dishwasher",
    customer: "Cafe Lumen",
    issue: "Final rinse temperature low; booster heater relay clicking.",
    priority: "medium",
    status: "assigned",
    technicianId: "t3",
    dueDate: day(3),
    createdAt: day(-1),
    images: [],
  },
  {
    id: "RP-1045",
    device: "TurboChef Tornado 2 control board",
    category: "Control board",
    customer: "Slice House",
    issue: "Display dead, 24V rail measures 3V. Bench repair.",
    priority: "high",
    status: "in_progress",
    technicianId: "t1",
    dueDate: day(0),
    createdAt: day(-3),
    images: [],
  },
  {
    id: "RP-1044",
    device: "True T-49 reach-in refrigerator",
    category: "Refrigeration",
    customer: "Mercado Central",
    issue: "Not holding temp, evaporator fan intermittent.",
    priority: "medium",
    status: "in_progress",
    technicianId: "t2",
    dueDate: day(2),
    createdAt: day(-2),
    images: [],
  },
  {
    id: "RP-1043",
    device: "Vulcan 1VK45 fryer",
    category: "Fryer",
    customer: "Golden Wing",
    issue: "Ignition lockout after 3 tries. Ignition module on order.",
    priority: "medium",
    status: "waiting_parts",
    technicianId: "t3",
    dueDate: day(-1),
    createdAt: day(-5),
    images: [],
  },
  {
    id: "RP-1042",
    device: "Hoshizaki KM-520 ice machine",
    category: "Ice machine",
    customer: "Harbor Hotel",
    issue: "Compressor short cycling; control board replaced, monitoring.",
    priority: "low",
    status: "waiting_parts",
    technicianId: "t2",
    dueDate: day(4),
    createdAt: day(-6),
    images: [],
  },
  {
    id: "RP-1041",
    device: "Merrychef eikon e2s",
    category: "Oven",
    customer: "Cafe Lumen",
    issue: "Magnetron fault E101. Replaced HV diode and capacitor.",
    priority: "high",
    status: "done",
    technicianId: "t1",
    dueDate: day(-1),
    createdAt: day(-7),
    images: [],
  },
  {
    id: "RP-1040",
    device: "Traulsen G-series freezer",
    category: "Refrigeration",
    customer: "Bistro Verde",
    issue: "Defrost timer stuck; replaced and verified cycle.",
    priority: "low",
    status: "done",
    technicianId: "t2",
    dueDate: day(-2),
    createdAt: day(-8),
    images: [],
  },
];

export interface ChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  /** Photos attached by the technician (data URLs). */
  images?: string[];
  /** IDs of knowledge-base documents the agent drew on. */
  sources?: string[];
  /** The logged model call that produced this reply, when there was one. */
  turnId?: string;
  /** The asker's verdict on that reply: 1 helpful, -1 not helpful. */
  rating?: 1 | -1;
}

export type DocKind = "manual" | "schematic" | "repair_note";

export interface KnowledgeDoc {
  id: string;
  title: string;
  kind: DocKind;
  category: string;
  source: string;
  addedAt: string; // YYYY-MM-DD
  /** Text of the document, when we have it (repair notes written in the app). */
  content?: string;
  /** Name of the stored file, when the document was uploaded with one. */
  fileName?: string;
  /** Pages read from the file; undefined when its text could not be read. */
  pageCount?: number;
}

export const DOC_KIND_LABEL: Record<DocKind, string> = {
  manual: "Manual",
  schematic: "Schematic",
  repair_note: "Repair note",
};

export const AVATAR_COLORS = [
  "bg-sky-100 text-sky-700",
  "bg-amber-100 text-amber-700",
  "bg-emerald-100 text-emerald-700",
  "bg-violet-100 text-violet-700",
  "bg-rose-100 text-rose-700",
  "bg-teal-100 text-teal-700",
];

export const DOCS: KnowledgeDoc[] = [
  { id: "d1", title: "Rational iCombi Pro service manual", kind: "manual", category: "Oven", source: "Parts Town", addedAt: day(-30) },
  { id: "d2", title: "Manitowoc Indigo NXT technician handbook", kind: "manual", category: "Ice machine", source: "Parts Town", addedAt: day(-28) },
  { id: "d3", title: "Hobart AM15 wiring diagram", kind: "schematic", category: "Dishwasher", source: "Parts Town", addedAt: day(-21) },
  { id: "d4", title: "TurboChef Tornado 2 control board schematic", kind: "schematic", category: "Control board", source: "Parts Town", addedAt: day(-18) },
  { id: "d5", title: "Vulcan VK fryer ignition lockout checklist", kind: "repair_note", category: "Fryer", source: "Luis Herrera", addedAt: day(-9), content: "Lockout after 3 tries is almost always the flame sensor or the ignition module. Clean the flame sensor rod first, then check for 24V at the module during the trial. If voltage is present and there is no spark, replace the module." },
  { id: "d6", title: "Merrychef E101 magnetron fault: what actually fixed it", kind: "repair_note", category: "Oven", source: "Ana Morales", addedAt: day(-6), content: "E101 came back after swapping the magnetron alone. The real fault was a shorted HV diode taking the capacitor with it. Test both with the unit unplugged and discharged before ordering a magnetron." },
  { id: "d7", title: "True T-series parts and service manual", kind: "manual", category: "Refrigeration", source: "Parts Town", addedAt: day(-4) },
];

export type EventType =
  | "created"
  | "assigned"
  | "unassigned"
  | "status"
  | "priority"
  | "due"
  | "issue"
  | "photo"
  | "agent"
  | "note";

/** One entry in a repair's audit trail. Events are append-only. */
export interface ActivityEvent {
  id: string;
  repairId: string;
  at: number; // epoch ms
  actor: string; // display name of who did it
  type: EventType;
  /** Reads after the actor's name ("assigned to Ana"); for notes, the note body. */
  text: string;
  /** Time logged with a note, in minutes. */
  minutes?: number;
}

export function formatMinutes(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && `${h}h`, m && `${m}m`].filter(Boolean).join(" ") || "0m";
}

export function timeAgo(at: number) {
  const mins = Math.floor((Date.now() - at) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 24) return `${Math.floor(mins / 60)}h ago`;
  return new Date(at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
