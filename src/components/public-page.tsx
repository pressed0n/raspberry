"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { BookOpen, Eye, LoaderCircle, Moon, Sun } from "lucide-react";
import { PageGlyph } from "./page-glyph";
import { publicApiPath, type PublicPagePayload } from "@/lib/share";
import { applyTheme, DEFAULT_THEME, nextTheme, readTheme, storeTheme, type Theme } from "@/lib/theme";
import { applyStoredPalette } from "@/lib/settings";

const BlockEditor = dynamic(() => import("./block-editor"), {
  ssr: false,
  loading: () => <div className="editor-loading"><LoaderCircle className="spin" size={16} />Opening page…</div>,
});

function RaspberryMark() {
  return (
    <svg width={18} height={22} viewBox="0 0 32 38" fill="none" aria-hidden="true">
      <path d="M15 9C9 9 5 5 5 2c6-1 11 1 11 7M17 9c0-5 4-8 10-7-1 5-5 7-10 7" fill="currentColor" opacity="0.75" />
      <g fill="currentColor">
        <circle cx="10" cy="14" r="6" /><circle cx="22" cy="14" r="6" /><circle cx="6" cy="24" r="5.5" />
        <circle cx="16" cy="24" r="6" /><circle cx="26" cy="24" r="5.5" /><circle cx="11" cy="32" r="5" />
        <circle cx="21" cy="32" r="5" />
      </g>
    </svg>
  );
}

export default function PublicPageView({ token }: { token: string }) {
  const [payload, setPayload] = useState<PublicPagePayload | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const [theme, setTheme] = useState<Theme>(DEFAULT_THEME);

  useEffect(() => {
    const stored = readTheme();
    setTheme(stored);
    applyTheme(stored);
    applyStoredPalette(stored);
  }, []);

  const toggleTheme = () => {
    const next = nextTheme(theme);
    setTheme(next);
    storeTheme(next);
    applyTheme(next);
    applyStoredPalette(next);
  };

  useEffect(() => {
    let alive = true;
    setStatus("loading");
    void fetch(publicApiPath(token), { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Unavailable");
        return (await response.json()) as PublicPagePayload;
      })
      .then((data) => {
        if (!alive) return;
        setPayload(data);
        setStatus("ready");
      })
      .catch(() => {
        if (alive) setStatus("unavailable");
      });
    return () => { alive = false; };
  }, [token]);

  return (
    <div className="public-app">
      <header className="topbar public-topbar">
        <div className="topbar-row">
          <div className="public-brand">
            <span className="brand-mark"><RaspberryMark /></span>
            <span className="brand-name">Raspberry</span>
          </div>
          <span className="spacer" />
          <span className="pill badge-readonly"><Eye size={12} />View only</span>
          <button
            type="button"
            className="icon-btn"
            onClick={toggleTheme}
            aria-label={`Switch to ${nextTheme(theme)} theme`}
            title={`Switch to ${nextTheme(theme)} theme`}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      <main className="main">
        {status === "loading" ? (
          <div className="empty"><LoaderCircle className="spin" size={18} /><p>Loading shared page…</p></div>
        ) : status === "unavailable" || !payload ? (
          <div className="empty">
            <BookOpen size={22} strokeWidth={1.5} />
            <h1>Page unavailable</h1>
            <p>This link may have been turned off, reset, or moved to trash.</p>
          </div>
        ) : (
          <div className="scroll">
            <article className="doc">
              <div className="doc-icon is-readonly" aria-hidden>
                <PageGlyph icon={payload.page.icon} size={18} />
              </div>

              <h1 className="doc-title">{payload.page.title || "Untitled"}</h1>

              <div className="doc-meta">
                <span>{payload.page.wordCount === 1 ? "1 word" : `${payload.page.wordCount} words`}</span>
                <span className="dot" />
                <span>Updated {new Date(payload.page.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
              </div>

              <div className="doc-body">
                <BlockEditor
                  key={payload.page.id}
                  theme={theme}
                  readOnly
                  initialContent={payload.page.content}
                  onChange={() => {}}
                  bridge={{
                    pageId: payload.page.id,
                    pages: [],
                    onOpenPage: async () => {},
                    onPagesChanged: async () => {},
                    onError: () => {},
                    readOnly: true,
                    publicToken: token,
                    publicDatabases: payload.databases,
                  }}
                />
              </div>
            </article>
          </div>
        )}
      </main>
    </div>
  );
}
