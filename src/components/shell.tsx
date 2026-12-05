"use client";

import {
  BookOpen,
  ClipboardList,
  HardHat,
  LayoutDashboard,
  Settings,
  Users,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { StoreProvider, useStore } from "@/lib/store";
import { NewRepairDialog } from "./new-repair-dialog";
import { RepairDrawer } from "./repair-drawer";

const NAV = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/repairs", label: "Repairs", icon: ClipboardList },
  { href: "/technicians", label: "Technicians", icon: Users },
  { href: "/knowledge", label: "Knowledge base", icon: BookOpen },
  { href: "/settings", label: "Settings", icon: Settings },
];

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const s = useStore();
  const openRepair = s.repairs.find((r) => r.id === s.openId);
  const initials = s.company.owner
    .split(" ")
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  // The technician's own view: no owner navigation, built for a phone.
  if (pathname === "/tech" || pathname.startsWith("/tech/"))
    return (
      <div className="flex h-screen flex-col bg-zinc-50 text-zinc-900">
        <header className="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-white px-4 py-2.5">
          <span className="flex size-7 items-center justify-center rounded-lg bg-orange-600 text-white">
            <Wrench size={15} />
          </span>
          <span className="text-[15px] font-semibold tracking-tight">Kamari</span>
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
            Technician
          </span>
          <Link
            href="/"
            className="ml-auto text-xs text-zinc-500 underline-offset-2 hover:underline"
          >
            Owner view
          </Link>
        </header>
        <main className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
          {children}
        </main>
      </div>
    );

  return (
    <div className="flex h-screen flex-col bg-zinc-50 text-zinc-900 md:flex-row">
      <nav
        aria-label="Main"
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-200 bg-white p-2 md:hidden"
      >
        {NAV.map(({ href, label, icon: Icon }) => {
          const active =
            href === "/" ? pathname === "/" : pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? "page" : undefined}
              className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm ${
                active ? "bg-zinc-100 font-medium" : "text-zinc-600"
              }`}
            >
              <Icon size={15} />
              {label}
            </Link>
          );
        })}
      </nav>
      <nav className="hidden w-56 shrink-0 flex-col border-r border-zinc-200 bg-white p-3 md:flex">
        <div className="flex items-center gap-2 px-2 py-2">
          <span className="flex size-7 items-center justify-center rounded-lg bg-orange-600 text-white">
            <Wrench size={15} />
          </span>
          <span className="truncate text-[15px] font-semibold tracking-tight">
            Kamari
          </span>
        </div>
        <ul className="mt-4 space-y-0.5">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active =
              href === "/" ? pathname === "/" : pathname.startsWith(href);
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm ${
                    active
                      ? "bg-zinc-100 font-medium text-zinc-900"
                      : "text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
                  }`}
                >
                  <Icon size={16} />
                  {label}
                </Link>
              </li>
            );
          })}
        </ul>
        <Link
          href="/tech"
          className="mt-auto flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
        >
          <HardHat size={16} />
          Technician view
        </Link>
        <div className="mt-2 flex items-center gap-2.5 rounded-lg border border-zinc-200 p-2">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-xs font-semibold text-white">
            {initials || "?"}
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{s.company.owner}</p>
            <p className="truncate text-xs text-zinc-500">{s.company.name}</p>
          </div>
        </div>
      </nav>

      <main className="flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
        {children}
      </main>

      {openRepair && (
        <RepairDrawer
          repair={openRepair}
          technicians={s.technicians}
          events={s.events.filter((e) => e.repairId === openRepair.id)}
          onAddNote={(text, minutes) => s.addNote(openRepair.id, text, minutes)}
          onClose={() => s.setOpenId(null)}
          onUpdate={s.update}
          onAssign={s.assign}
          onOpenAgent={
            openRepair.technicianId
              ? () => {
                  s.setAgentRepairId(openRepair.id);
                  s.setOpenId(null);
                  router.push(`/technicians/${openRepair.technicianId}`);
                }
              : undefined
          }
        />
      )}
      {s.creating && (
        <NewRepairDialog
          technicians={s.technicians}
          onClose={() => s.setCreating(false)}
          onCreate={(r) => {
            s.create(r);
            s.setCreating(false);
          }}
        />
      )}
    </div>
  );
}

export default function Shell({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <Frame>{children}</Frame>
    </StoreProvider>
  );
}

export function PageHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle: string;
  action?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-zinc-500">{subtitle}</p>
      </div>
      {action}
    </header>
  );
}

export const primaryButton =
  "inline-flex items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40";
