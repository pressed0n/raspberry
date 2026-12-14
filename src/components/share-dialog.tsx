"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, ExternalLink, Globe, LoaderCircle, RotateCw, Trash2, UserPlus } from "lucide-react";
import Modal from "./modal";
import { request } from "@/lib/api-client";
import type { PageShareState, ShareRole } from "@/lib/share";

export default function ShareDialog({
  pageId,
  pageTitle,
  onClose,
  onChanged,
}: {
  pageId: string;
  pageTitle: string;
  onClose: () => void;
  onChanged?: (isShared: boolean) => void;
}) {
  const [state, setState] = useState<PageShareState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ShareRole>("editor");
  const [copied, setCopied] = useState(false);

  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const syncState = useCallback((next: PageShareState) => {
    setState(next);
    onChangedRef.current?.(next.users.length > 0 || next.publicLink.enabled);
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    void request<PageShareState>(`/api/pages/${encodeURIComponent(pageId)}/shares`)
      .then((result) => {
        if (alive) syncState(result);
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : "Unable to load sharing settings.");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [pageId, syncState]);

  const addUser = async (targetEmail: string, targetRole: ShareRole) => {
    const trimmed = targetEmail.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await request<PageShareState>(`/api/pages/${encodeURIComponent(pageId)}/shares`, {
        method: "POST",
        body: JSON.stringify({ email: trimmed, role: targetRole }),
      });
      syncState(next);
      setEmail("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to share with this user.");
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void addUser(email, role);
  };

  const changeUserRole = async (userEmail: string, nextRole: ShareRole) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await request<PageShareState>(`/api/pages/${encodeURIComponent(pageId)}/shares`, {
        method: "POST",
        body: JSON.stringify({ email: userEmail, role: nextRole }),
      });
      syncState(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update role.");
    } finally {
      setBusy(false);
    }
  };

  const removeUser = async (userId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await request<PageShareState>(`/api/pages/${encodeURIComponent(pageId)}/shares/${encodeURIComponent(userId)}`, {
        method: "DELETE",
      });
      syncState(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to remove access.");
    } finally {
      setBusy(false);
    }
  };

  const togglePublic = async (enabled: boolean, regenerate = false) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      const next = await request<PageShareState>(`/api/pages/${encodeURIComponent(pageId)}/shares/public`, {
        method: "PATCH",
        body: JSON.stringify({ enabled, ...(regenerate ? { regenerate: true } : {}) }),
      });
      syncState(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update public link.");
    } finally {
      setBusy(false);
    }
  };

  const publicUrl = state?.publicLink.enabled && state.publicLink.path && typeof window !== "undefined"
    ? `${window.location.origin}${state.publicLink.path}`
    : "";

  const copyLink = async () => {
    if (!publicUrl) return;
    try {
      await navigator.clipboard.writeText(publicUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Copy the link from the field below.");
    }
  };

  const needle = email.trim().toLowerCase();
  const suggestions = (state?.availableUsers ?? []).filter((user) =>
    !needle || user.email.toLowerCase().includes(needle) || user.displayName.toLowerCase().includes(needle),
  );

  return (
    <Modal title={`Share “${pageTitle || "Untitled"}”`} onClose={onClose}>
      <div className="share-body">
        {loading ? (
          <div className="panel-empty"><LoaderCircle className="spin" size={16} /> Loading sharing…</div>
        ) : (
          <>
            <section className="share-section" aria-label="Share with existing users">
              <div className="share-head">Share with people</div>
              <form className="share-form" onSubmit={onSubmit}>
                <input
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="Add existing user by email…"
                  aria-label="User email"
                  disabled={busy}
                  data-autofocus
                />
                <select
                  className="share-role"
                  value={role}
                  aria-label="Access role"
                  onChange={(event) => setRole(event.target.value as ShareRole)}
                  disabled={busy}
                >
                  <option value="editor">Can edit</option>
                  <option value="viewer">Can view</option>
                </select>
                <button type="submit" className="btn-primary" disabled={busy || !email.trim()}>
                  <UserPlus size={14} />Share
                </button>
              </form>

              {suggestions.length > 0 && (
                <div className="share-suggest" aria-label="Existing users">
                  {suggestions.map((user) => (
                    <button
                      key={user.userId}
                      type="button"
                      className="share-chip"
                      disabled={busy}
                      onClick={() => void addUser(user.email, role)}
                      title={`Share with ${user.email}`}
                    >
                      <span className="share-chip-name">{user.displayName}</span>
                      <span className="share-chip-email">{user.email}</span>
                    </button>
                  ))}
                </div>
              )}

              {state?.users.length ? (
                <div className="share-list">
                  {state.users.map((user) => (
                    <div key={user.userId} className="share-row">
                      <div className="share-user">
                        <strong>{user.displayName}</strong>
                        <span>{user.email}</span>
                      </div>
                      <select
                        className="share-role"
                        value={user.role}
                        aria-label={`Role for ${user.displayName}`}
                        disabled={busy}
                        onChange={(event) => void changeUserRole(user.email, event.target.value as ShareRole)}
                      >
                        <option value="editor">Can edit</option>
                        <option value="viewer">Can view</option>
                      </select>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={busy}
                        onClick={() => void removeUser(user.userId)}
                        aria-label={`Remove ${user.displayName}`}
                        title="Remove access"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="share-hint">Shared users see this page and its subpages in their workspace.</p>
              )}
            </section>

            <section className="share-section share-public" aria-label="Public read-only link">
              <div className="share-public-row">
                <span className="share-globe"><Globe size={16} /></span>
                <div className="share-user">
                  <strong>Anyone with the link</strong>
                  <span>Can view · No sign-in required</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(state?.publicLink.enabled)}
                  aria-label="Anyone with the link"
                  className={`share-switch${state?.publicLink.enabled ? " is-on" : ""}`}
                  disabled={busy}
                  onClick={() => void togglePublic(!state?.publicLink.enabled)}
                >
                  <span className="share-switch-knob" />
                </button>
              </div>

              {state?.publicLink.enabled && state.publicLink.path && (
                <div className="share-link-box">
                  <div className="share-link-row">
                    <input
                      type="text"
                      readOnly
                      value={publicUrl}
                      aria-label="Public share link"
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <button type="button" className="btn-ghost" onClick={() => void copyLink()}>
                      {copied ? <Check size={13} /> : <Copy size={13} />}
                      {copied ? "Copied" : "Copy link"}
                    </button>
                    <a
                      className="btn-ghost"
                      href={state.publicLink.path}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <ExternalLink size={13} />Open
                    </a>
                  </div>
                  <div className="share-link-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busy}
                      onClick={() => void togglePublic(true, true)}
                    >
                      <RotateCw size={12} />Reset link
                    </button>
                    <span className="share-hint">Viewers can read this page and its embedded tables, and cannot edit.</span>
                  </div>
                </div>
              )}
            </section>

            {error && <div className="share-error" role="alert">{error}</div>}
          </>
        )}
      </div>
    </Modal>
  );
}
