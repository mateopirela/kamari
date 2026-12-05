"use client";

import { Wrench } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { backend, backendConfigured, callbackURL } from "./backend";

export interface Me {
  email: string;
  role: "owner" | "technician";
  /** Set for technicians: their row in the technicians table. */
  technicianId: string | null;
}

type State =
  | { status: "loading" }
  | { status: "signed_out"; google: boolean; notice?: string }
  | { status: "no_access"; email: string | null; workspaceClaimed: boolean }
  | { status: "ready"; me: Me }
  | { status: "error"; message: string };

interface Auth {
  me: Me;
  signOut: () => void;
}

const Ctx = createContext<Auth | null>(null);

export function useAuth() {
  const auth = useContext(Ctx);
  if (!auth) throw new Error("useAuth must be used inside AuthGate");
  return auth;
}

async function resolve(): Promise<State> {
  const auth = backend().auth;
  // Waits for a sign-in link or OAuth redirect on this page to finish first.
  const { data, error } = await auth.getSession();
  if (error && error.status === 0)
    return { status: "error", message: "Can't reach the server. Check your connection and reload." };

  if (!data?.session) {
    const methods = await auth.getMethods();
    const redirect = auth.getRedirectResult?.();
    return {
      status: "signed_out",
      google: Boolean(methods.data?.social.some((p) => p.id === "google")),
      notice: redirect?.error
        ? "That sign-in link didn't work or has expired. Request a new one."
        : undefined,
    };
  }

  const who = await backend().rpc("whoami");
  if (who.error)
    return { status: "error", message: "Couldn't load your account. Reload to try again." };
  const info = who.data as {
    email: string | null;
    role: Me["role"] | null;
    technician_id: string | null;
    workspace_claimed: boolean;
  };
  if (!info.role || !info.email)
    return {
      status: "no_access",
      email: info.email ?? data.session.user.email ?? null,
      workspaceClaimed: info.workspace_claimed,
    };
  return {
    status: "ready",
    me: { email: info.email, role: info.role, technicianId: info.technician_id },
  };
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-50 p-4 text-zinc-900">
      <div className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm">
        <div className="mb-5 flex items-center gap-2">
          <span className="flex size-8 items-center justify-center rounded-lg bg-orange-600 text-white">
            <Wrench size={16} />
          </span>
          <span className="text-base font-semibold tracking-tight">Kamari</span>
        </div>
        {children}
      </div>
    </div>
  );
}

const input =
  "w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100";
const primary =
  "w-full rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40";
const secondary =
  "w-full rounded-md border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-40";

function SignIn({ google, notice }: { google: boolean; notice?: string }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(notice ?? null);

  const sendLink = async () => {
    setBusy(true);
    setError(null);
    const { error } = await backend().auth.signIn.magicLink({
      email: email.trim().toLowerCase(),
      callbackURL: callbackURL(),
    });
    setBusy(false);
    if (error) setError("Couldn't send the link. Check the address and try again in a minute.");
    else setSentTo(email.trim().toLowerCase());
  };

  const withGoogle = async () => {
    setBusy(true);
    setError(null);
    const { data, error } = await backend().auth.signIn.social({
      provider: "google",
      callbackURL: callbackURL(),
    });
    if (error || !data?.url) {
      setBusy(false);
      setError("Google sign-in isn't available right now.");
    } else window.location.assign(data.url);
  };

  if (sentTo)
    return (
      <Card>
        <h1 className="text-lg font-semibold">Check your inbox</h1>
        <p className="mt-1 text-sm text-zinc-600">
          We sent a sign-in link to <span className="font-medium">{sentTo}</span>.
          Open it on this device to continue.
        </p>
        <button onClick={() => setSentTo(null)} className={`${secondary} mt-5`}>
          Use a different email
        </button>
      </Card>
    );

  return (
    <Card>
      <h1 className="text-lg font-semibold">Sign in</h1>
      <p className="mt-1 text-sm text-zinc-600">
        Use the email your company invited.
      </p>
      {google && (
        <>
          <button onClick={withGoogle} disabled={busy} className={`${secondary} mt-5`}>
            Continue with Google
          </button>
          <p className="my-3 text-center text-xs text-zinc-400">or</p>
        </>
      )}
      <form
        className={google ? "" : "mt-5"}
        onSubmit={(e) => {
          e.preventDefault();
          sendLink();
        }}
      >
        <label className="block text-xs font-medium text-zinc-500">
          Email
          <input
            type="email"
            required
            autoFocus
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com"
            className={`${input} mt-1`}
          />
        </label>
        <button type="submit" disabled={busy || !email.trim()} className={`${primary} mt-3`}>
          {busy ? "Sending…" : "Email me a sign-in link"}
        </button>
      </form>
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {error}
        </p>
      )}
    </Card>
  );
}

function NoAccess({
  email,
  workspaceClaimed,
  onDone,
  onSignOut,
}: {
  email: string | null;
  workspaceClaimed: boolean;
  onDone: () => void;
  onSignOut: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (workspaceClaimed)
    return (
      <Card>
        <h1 className="text-lg font-semibold">You&apos;re not on the team yet</h1>
        <p className="mt-1 text-sm text-zinc-600">
          {email ? (
            <>
              <span className="font-medium">{email}</span> hasn&apos;t been
              invited.
            </>
          ) : (
            "This account hasn't been invited."
          )}{" "}
          Ask the owner to add this email as a technician, then sign in again.
        </p>
        <button onClick={onSignOut} className={`${secondary} mt-5`}>
          Sign out
        </button>
      </Card>
    );

  return (
    <Card>
      <h1 className="text-lg font-semibold">Set up your workspace</h1>
      <p className="mt-1 text-sm text-zinc-600">
        Nobody owns this workspace yet. You&apos;ll become its owner
        {email ? (
          <>
            {" "}
            as <span className="font-medium">{email}</span>
          </>
        ) : null}
        , and can then invite technicians.
      </p>
      <form
        className="mt-5"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          const { data, error } = await backend().rpc("claim_workspace", {
            owner_name: name.trim(),
          });
          setBusy(false);
          if (error || data !== true)
            setError("Couldn't set up the workspace. Someone may have claimed it already; reload to check.");
          else onDone();
        }}
      >
        <label className="block text-xs font-medium text-zinc-500">
          Your name
          <input
            required
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={`${input} mt-1`}
          />
        </label>
        <button type="submit" disabled={busy || !name.trim()} className={`${primary} mt-3`}>
          {busy ? "Setting up…" : "Become the owner"}
        </button>
      </form>
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {error}
        </p>
      )}
      <button onClick={onSignOut} className="mt-4 text-xs text-zinc-500 underline-offset-2 hover:underline">
        Sign out
      </button>
    </Card>
  );
}

/** Shows sign-in until the visitor is a signed-in, invited member. */
export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: "loading" });

  const check = useCallback(() => {
    resolve().then(setState, () =>
      setState({ status: "error", message: "Something went wrong. Reload to try again." }),
    );
  }, []);

  useEffect(() => {
    if (backendConfigured) check();
  }, [check]);

  const signOut = useCallback(() => {
    backend()
      .auth.signOut()
      // A full reload drops every piece of the signed-in user's state.
      .finally(() => window.location.replace(window.location.origin));
  }, []);

  if (!backendConfigured)
    return (
      <Card>
        <h1 className="text-lg font-semibold">Backend not configured</h1>
        <p className="mt-1 text-sm text-zinc-600">
          AMPLIFY_BACKEND_URL and AMPLIFY_BACKEND_PUBLISHABLE_KEY are missing.
          Add them to .env.local and restart the dev server.
        </p>
      </Card>
    );

  switch (state.status) {
    case "loading":
      return (
        <div className="flex min-h-screen items-center justify-center bg-zinc-50 text-sm text-zinc-500">
          Checking sign-in…
        </div>
      );
    case "error":
      return (
        <Card>
          <h1 className="text-lg font-semibold">Can&apos;t load Kamari</h1>
          <p className="mt-1 text-sm text-zinc-600">{state.message}</p>
        </Card>
      );
    case "signed_out":
      return <SignIn google={state.google} notice={state.notice} />;
    case "no_access":
      return (
        <NoAccess
          email={state.email}
          workspaceClaimed={state.workspaceClaimed}
          onDone={check}
          onSignOut={signOut}
        />
      );
    case "ready":
      return (
        <Ctx.Provider value={{ me: state.me, signOut }}>{children}</Ctx.Provider>
      );
  }
}
