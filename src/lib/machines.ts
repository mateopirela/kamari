import index from "../../manuals/index.json";

/** A machine the shop has a service manual for (one per entry in manuals/index.json). */
export interface Machine {
  /** Display name, also used as the repair's equipment. */
  name: string;
  /** Repair category the machine belongs to. */
  category: string;
  manufacturer: string;
  /** The manual's file name in manuals/. */
  manual: string;
}

export const MACHINES: Machine[] = Object.entries(
  index as Record<string, { machine: string; category: string; source: string }>,
)
  .map(([manual, m]) => ({
    name: m.machine,
    category: m.category,
    manufacturer: m.source,
    manual,
  }))
  .sort((a, b) => a.name.localeCompare(b.name));
