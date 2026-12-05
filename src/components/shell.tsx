"use client";

import {
  BookOpen,
  ClipboardList,
  HardHat,
  LogOut,
  LayoutDashboard,
  Settings,
  Users,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { AuthGate, useAuth } from "@/lib/auth";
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
  const { me, signOut } = useAuth();

  // A technician only ever sees their own workspace.
  const home = me.role === "technician" ? `/tech/${me.technicianId}` : null;
  const misplaced = home !== null && pathname !== home;
  useEffect(() => {
    if (misplaced && home) router.replace(home);
  }, [misplaced, home, router]);

  const openRepair = s.repairs.find((r) => r.id === s.openId);
  const initials = s.company.owner
    .split(" ")
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const banner = s.error && (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-3 bg-red-600 px-4 py-2 text-sm text-white"
    >
      <span className="flex-1">{s.error}</span>
      <button onClick={s.dismissError} className="underline underline-offset-2">
        Dismiss
      </button>
    </div>
  );

  if (misplaced || s.loading)
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-50 text-sm text-zinc-500">
        Loading…
      </div>
    );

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
          {me.role === "owner" ? (
            <Link
              href="/"
              className="ml-auto text-xs text-zinc-500 underline-offset-2 hover:underline"
            >
              Owner view
            </Link>
          ) : (
            <button
              onClick={signOut}
              className="ml-auto inline-flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-900"
            >
              <LogOut size={13} />
              Sign out
            </button>
          )}
        </header>
        {banner}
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
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{s.company.owner}</p>
            <p className="truncate text-xs text-zinc-500" title={me.email}>
              {me.email}
            </p>
          </div>
          <button
            onClick={signOut}
            aria-label="Sign out"
            title="Sign out"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
          >
            <LogOut size={15} />
          </button>
        </div>
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {banner}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
          {children}
        </main>
      </div>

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
                  s.setOpenId(null);
                  router.push(
                    `/technicians/${openRepair.technicianId}?repair=${encodeURIComponent(openRepair.id)}`,
                  );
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
    <AuthGate>
      <StoreProvider>
        <Frame>{children}</Frame>
      </StoreProvider>
    </AuthGate>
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
