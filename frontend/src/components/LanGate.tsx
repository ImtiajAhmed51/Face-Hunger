import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { LAN_SESSION_REQUIRED, mutate } from "../api";
import { Icon } from "./Icon";
import { apiKey, fetchApi, queryClient } from "../queryClient";
import { Button } from "./primitives/button";

export interface AuthStatus {
  pin_enabled: boolean;
  guest_enabled: boolean;
  is_local_host: boolean;
  authenticated: boolean;
  role: "admin" | "guest" | null;
  viewer_enabled?: boolean;
  viewer_name?: string | null;
}

const AUTH_PATH = "/auth/status";
const AUTH_KEY = apiKey(AUTH_PATH);

function discardSessionData() {
  queryClient.removeQueries({ predicate: query => query.queryKey[1] !== AUTH_PATH });
}

export function LanGate({ children }: { children: (sessionBanner: ReactNode, readOnly: boolean) => ReactNode }) {
  const auth = useQuery({
    queryKey: AUTH_KEY,
    queryFn: ({ signal }) => fetchApi<AuthStatus>(AUTH_PATH, signal),
    meta: { noGlobalRefresh: true },
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    staleTime: 0,
  });
  const { refetch } = auth;
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"admin" | "viewer">("admin");

  const status = auth.data;
  const viewerAvailable = Boolean(status?.viewer_enabled || status?.guest_enabled);
  const viewerMode = viewerAvailable && mode === "viewer";
  const locked = status !== undefined && !status.authenticated;
  useEffect(() => {
    const onSessionRequired = () => {
      queryClient.setQueryData<AuthStatus>(AUTH_KEY, current => current && ({ ...current, authenticated: false, role: null }));
      void refetch();
    };
    window.addEventListener(LAN_SESSION_REQUIRED, onSessionRequired);
    return () => window.removeEventListener(LAN_SESSION_REQUIRED, onSessionRequired);
  }, [refetch]);
  useEffect(() => {
    if (locked) discardSessionData();
  }, [locked]);

  const completeSignIn = async (path: string, credentials: object) => {
    await mutate(path, credentials);
    const next = await refetch();
    if (!next.data?.authenticated || next.error) {
      throw next.error ?? new Error("The browser did not keep this sign-in. Allow cookies for Face Hunger and try again.");
    }
  };

  const submitPin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pin.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await completeSignIn(viewerMode ? "/auth/viewer" : "/auth/unlock", { pin: pin.trim() });
      setPin("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
    } finally {
      setBusy(false);
    }
  };

  const enterGuest = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await completeSignIn("/auth/guest", {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Guest mode unavailable");
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await mutate("/auth/logout", {});
      setMode("admin");
      queryClient.setQueryData<AuthStatus>(AUTH_KEY, current => current && ({ ...current, authenticated: false, role: null }));
      await refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign out");
    } finally {
      setBusy(false);
    }
  };

  if (!status || auth.isError) {
    return <main className="lan-gate">
      <div className="lan-gate-card">
        <div className="lan-gate-icon"><Icon name="shield" size={28} /></div>
        <h1>Face Hunger</h1>
        {auth.isError ? <>
          <p className="lan-gate-desc" role="alert">Cannot connect to Face Hunger. Check the server address, Wi-Fi connection, and HTTPS certificate, then retry.</p>
          <Button type="button" className="button primary lan-gate-btn" disabled={auth.isFetching} onClick={() => void refetch()}>
            {auth.isFetching ? "Connecting…" : "Try again"}
          </Button>
        </> : <p className="lan-gate-desc" role="status">Checking network access…</p>}
      </div>
    </main>;
  }

  if (locked) {
    return (
      <div className="lan-gate" role="dialog" aria-modal="true" aria-labelledby="lan-gate-title">
        <div className="lan-gate-card">
          <div className="lan-gate-icon"><Icon name="shield" size={28} /></div>
          <h1 id="lan-gate-title">Face Hunger</h1>
          {status?.pin_enabled ? <>
          <p className="lan-gate-desc">Choose how to open this library.</p>
          {viewerAvailable && <div className="lan-access-choices" role="group" aria-label="Access type">
            {([
              ["admin", "Admin", "Full library access", "shield"],
              ["viewer", "Viewer", "Browse photos and videos", "photo"],
            ] as const).map(([value, label, description, icon]) => <Button key={value} type="button"
              className="lan-access-choice" aria-pressed={mode === value} disabled={busy}
              onClick={() => { setMode(value); setPin(""); setError(""); }}>
              <Icon name={icon} size={20} /><strong>{label}</strong><small>{description}</small>
            </Button>)}
          </div>}
          {(!viewerMode || status.viewer_enabled) && <form onSubmit={submitPin} className="lan-gate-form">
            <input
              type="password"
              autoComplete="current-password"
              autoFocus
              maxLength={128}
              minLength={4}
              placeholder={viewerMode ? "Viewer access code (4+ characters)" : "Network passphrase (4+ characters)"}
              aria-label={viewerMode ? "Viewer access code" : "Network passphrase"}
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              className="lan-gate-input"
            />
            <Button type="submit" className="button primary lan-gate-btn" disabled={busy || pin.trim().length < 4}>
              {busy ? "Signing in…" : viewerMode ? "Open viewer" : "Sign in as admin"}
            </Button>
          </form>}
          {viewerMode && status.guest_enabled && (
            <Button type="button" className="button lan-gate-btn lan-gate-guest" disabled={busy} onClick={() => void enterGuest()}>
              Continue as guest
            </Button>
          )}
          {error && <p className="lan-gate-error" role="alert">{error}</p>}
          </> : <p className="lan-gate-desc">The library owner must enable network access on the host Mac.</p>}
        </div>
      </div>
    );
  }

  const guest = status?.role === "guest";
  const sessionBanner = status?.authenticated && !status.is_local_host ? (
    <div className="lan-session-banner">
      <div className="lan-session-status" role="status">
        <span className="lan-session-icon"><Icon name="shield" size={16} /></span>
        <span>{guest ? `${status.viewer_name || "Guest"} · Viewer` : "Admin · Full library access"}</span>
      </div>
      {!guest && <Link to="/settings?section=access" className="button small lan-session-action">Manage access</Link>}
      <Button type="button" className="button small lan-session-action" disabled={busy} onClick={() => void logout()}>
        {busy ? "Signing out…" : "Sign out"}
      </Button>
      {error && <p className="lan-session-error" role="alert">{error}</p>}
    </div>
  ) : null;

  return children(sessionBanner, guest);
}
