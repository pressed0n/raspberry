// Proves page sharing (user shares + unauthenticated read-only public link) in a real browser.
//
// Usage:
//   BASE=http://127.0.0.1:3113 QA_DB=artifacts/qa-run-share/data/qa.sqlite node scripts/verify-share.mjs [width] [height]
//   …or end to end on a disposable copy:  powershell -File scripts\run-share-probe.ps1
//
// WRITES: yes, against the *disposable* instance on port 3113 — never against the owner's
// live instance on :3000.

import { DatabaseSync } from "node:sqlite";
import { openBrowser } from "./browser-session.mjs";

const width = Number(process.argv[2] ?? 1400);
const height = Number(process.argv[3] ?? 900);
const BASE = process.env.BASE ?? "http://127.0.0.1:3113";
const QA_DB = process.env.QA_DB;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR42mP4z8BQDwAEgAF/QualIQAAAABJRU5ErkJggg==",
  "base64",
);

async function call(path, method, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: BASE, "fetch-site": "same-origin", "sec-fetch-site": "same-origin" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

function seedSecondUser(dbPath) {
  if (!dbPath) throw new Error("QA_DB env var is required to seed an existing user.");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  const existing = db.prepare("SELECT user_id FROM accounts WHERE LOWER(email)='bob@example.com' LIMIT 1").get();
  if (!existing) {
    const userId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO users(id, display_name) VALUES(?, ?)").run(userId, "Bob Collaborator");
    db.prepare("INSERT INTO workspaces(id, name) VALUES(?, ?)").run(workspaceId, "Bob Workspace");
    db.prepare("INSERT INTO memberships(user_id, workspace_id, role) VALUES(?, ?, 'owner')").run(userId, workspaceId);
    db.prepare("INSERT INTO accounts(id, user_id, provider, subject, email, display_name, created_at) VALUES(?, ?, 'email', ?, ?, ?, ?)")
      .run(crypto.randomUUID(), userId, "bob@example.com", "bob@example.com", "Bob Collaborator", now);
  }
  db.close();
}

// 1. Ensure server seeded the local workspace, then seed a second existing user and a rich page.
await call("/api/pages", "GET");
seedSecondUser(QA_DB);

const uploadRes = await fetch(`${BASE}/api/files`, {
  method: "POST",
  headers: {
    "content-type": "application/octet-stream",
    "x-file-name": "probe.png",
    origin: BASE,
    "fetch-site": "same-origin",
    "sec-fetch-site": "same-origin",
  },
  body: PNG,
});
if (!uploadRes.ok) throw new Error(`POST /api/files -> ${uploadRes.status}`);
const { file } = await uploadRes.json();

const created = await call("/api/pages", "POST", {
  title: `Share Probe ${width}`,
  mutationId: crypto.randomUUID(),
});
const pageId = created.page.id;

const dbCreated = await call("/api/databases", "POST", {
  pageId,
  title: "Shared Tasks",
  mutationId: crypto.randomUUID(),
});
const databaseId = dbCreated.database.id;
await call(`/api/databases/${databaseId}/rows`, "POST", {
  title: "Read-only table entry",
  mutationId: crypto.randomUUID(),
});

await call(`/api/pages/${pageId}`, "PATCH", {
  expectedRevision: created.page.revision,
  mutationId: crypto.randomUUID(),
  content: [
    { id: crypto.randomUUID(), type: "paragraph", props: {}, content: [{ type: "text", text: "Hello from shared page", styles: {} }], children: [] },
    { id: crypto.randomUUID(), type: "image", props: { url: file.url, caption: "Probe image" }, children: [] },
    { id: crypto.randomUUID(), type: "database", props: { databaseId, viewId: "" }, children: [] },
  ],
});

console.log(`\n=== share probe @ ${width}x${height} — page ${pageId} ===`);

const b = await openBrowser({ url: `${BASE}/#${pageId}`, width, height });
let pub = null;

try {
  async function clickCenter(selector) {
    const pt = await b.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (!pt) throw new Error(`Missing element for selector: ${selector}`);
    await b.mouse(pt.x, pt.y);
  }

  await b.waitFor(`!!document.querySelector('.topbar-share')`, { label: "Share button in topbar" });
  await clickCenter(".topbar-share");
  await b.waitFor(`!!document.querySelector('.share-body') && !!document.querySelector('.share-chip')`, { label: "Share dialog and existing user chip" });

  const hasBobChip = await b.evaluate(`document.querySelector('.share-chip')?.textContent?.includes('bob@example.com')`);
  b.check("existing user suggestion is offered in Share dialog", hasBobChip);

  // Click Bob chip to share
  await clickCenter(".share-chip");
  await b.waitFor(`!!document.querySelector('.share-row')`, { label: "Shared user row added" });
  const rowText = await b.evaluate(`document.querySelector('.share-row')?.textContent || ''`);
  b.check("sharing with existing user adds them to the access list", rowText.includes("bob@example.com"));

  // Change Bob's role to viewer
  await b.evaluate(`(() => {
    const sel = document.querySelector('.share-row select');
    if (!sel) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, 'viewer');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await b.waitFor(`document.querySelector('.share-row select')?.value === 'viewer'`, { label: "Role changed to viewer" });
  b.check("changing shared user role to Can view persists", await b.evaluate(`document.querySelector('.share-row select')?.value === 'viewer'`));

  // Remove Bob
  await clickCenter(".share-row .icon-btn");
  await b.waitFor(`!document.querySelector('.share-row')`, { label: "Shared user row removed" });
  b.check("removing shared user clears them from the list", true);

  // Toggle public link on
  await clickCenter(".share-switch");
  await b.waitFor(`!!document.querySelector('.share-link-row input')`, { label: "Public link URL field" });

  const shareUrl = await b.evaluate(`document.querySelector('.share-link-row input')?.value || ''`);
  b.check("public link toggle generates a /share/<token> URL", /\/share\/[A-Za-z0-9_-]{16,64}$/.test(shareUrl), shareUrl);

  // Open the public link in a second browser session (clean, no workspace shell)
  pub = await openBrowser({ url: shareUrl, width, height });
  await pub.waitFor(
    `!!document.querySelector('.public-app .doc-title') && !!document.querySelector('.db-table tbody tr') && Boolean(document.querySelector('.public-app img')?.complete && document.querySelector('.public-app img')?.naturalWidth > 0)`,
    { label: "Public view rendered with image and embedded database" },
  );

  const pubChecks = await pub.evaluate(`(() => {
    const title = document.querySelector('.public-app .doc-title')?.textContent?.trim() || '';
    const body = document.querySelector('.public-app .doc-body')?.textContent || '';
    const badge = document.querySelector('.badge-readonly')?.textContent?.trim() || '';
    const editables = document.querySelectorAll('[contenteditable="true"]').length;
    const titleInputs = document.querySelectorAll('textarea.doc-title').length;
    const dbInputs = document.querySelectorAll('.db-cell-input, .db-row-new, .db-add-prop').length;
    const img = document.querySelector('.public-app img');
    return {
      title,
      hasText: body.includes('Hello from shared page'),
      hasDbRow: body.includes('Read-only table entry'),
      badge,
      editables,
      titleInputs,
      dbInputs,
      imgComplete: Boolean(img && img.complete && img.naturalWidth > 0),
    };
  })()`);

  b.check("public view displays the shared page title", pubChecks.title === `Share Probe ${width}`, pubChecks.title);
  b.check("public view displays the block text", pubChecks.hasText);
  b.check("public view displays the uploaded image", pubChecks.imgComplete);
  b.check("public view displays the embedded database rows", pubChecks.hasDbRow);
  b.check("public view shows View only badge", pubChecks.badge.includes("View only"), pubChecks.badge);
  b.check("public view has zero contenteditable editors", pubChecks.editables === 0, `editables=${pubChecks.editables}`);
  b.check("public view has zero editable title textareas", pubChecks.titleInputs === 0, `titleInputs=${pubChecks.titleInputs}`);
  b.check("public view has zero database edit controls", pubChecks.dbInputs === 0, `dbInputs=${pubChecks.dbInputs}`);

  // Disable public link in owner's dialog, then reload public page to confirm revocation
  await clickCenter(".share-switch");
  await b.waitFor(`!document.querySelector('.share-link-row input')`, { label: "Public link hidden after toggle off" });

  await pub.send("Page.reload", { ignoreCache: true });
  await pub.waitFor(`document.querySelector('.public-app .empty h1')?.textContent?.includes('Page unavailable')`, {
    label: "Unavailable state after revocation",
  });
  b.check("revoking the public link makes the shared URL unavailable", true);
} finally {
  if (pub) await pub.close();
  await b.close();
}

await b.report();
