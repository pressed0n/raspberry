import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openMigrated } from "./schema";
import { RaspberryService, AppError, type Actor } from "../src/server/service";
import { DatabaseService } from "../src/server/databases";
import { FileStore } from "../src/server/files";
import { DiskBlobs } from "../src/server/storage";
import { ShareService } from "../src/server/shares";
import { stamp } from "../src/server/sync";
import { isPublicSharePath } from "../src/proxy";
import { fileHref } from "../src/lib/database/property-types/files";
import { publicFileHref, publicPagePath } from "../src/lib/share";
import { adoptedRemote, initialSync } from "../src/lib/draft-sync";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function seedUsers(database: Awaited<ReturnType<typeof openMigrated>>) {
  const owner: Actor = { userId: randomUUID(), workspaceId: randomUUID(), clientId: "owner-client" };
  const collab: Actor = { userId: randomUUID(), workspaceId: randomUUID(), clientId: "collab-client" };
  const outsider: Actor = { userId: randomUUID(), workspaceId: randomUUID(), clientId: "outsider-client" };
  const now = new Date().toISOString();

  await database.transaction(async (sql) => {
    for (const [actor, name, email] of [
      [owner, "Alice Owner", "alice@example.com"],
      [collab, "Bob Collaborator", "bob@example.com"],
      [outsider, "Eve Outsider", "eve@example.com"],
    ] as const) {
      await sql.query("INSERT INTO users(id,display_name) VALUES($1,$2)", [actor.userId, name]);
      await sql.query("INSERT INTO workspaces(id,name) VALUES($1,$2)", [actor.workspaceId, `${name} Workspace`]);
      await sql.query("INSERT INTO memberships(user_id,workspace_id,role) VALUES($1,$2,'owner')", [actor.userId, actor.workspaceId]);
      await sql.query(
        "INSERT INTO accounts(id,user_id,provider,subject,email,display_name,created_at) VALUES($1,$2,'email',$3,$4,$5,$6)",
        [randomUUID(), actor.userId, email, email, name, now],
      );
    }
  });

  return { owner, collab, outsider };
}

async function setupFixture() {
  const db = await openMigrated();
  const uploadDir = mkdtempSync(join(tmpdir(), "raspberry-share-files-"));
  const previousUploadsDir = process.env.RASPBERRY_UPLOADS_DIR;
  process.env.RASPBERRY_UPLOADS_DIR = uploadDir;
  const files = new FileStore(db, new DiskBlobs());
  const pages = new RaspberryService(db);
  const databases = new DatabaseService(db);
  const shares = new ShareService(db, files);
  const users = await seedUsers(db);

  const cleanup = async () => {
    if (previousUploadsDir === undefined) delete process.env.RASPBERRY_UPLOADS_DIR;
    else process.env.RASPBERRY_UPLOADS_DIR = previousUploadsDir;
    await db.close();
    rmSync(uploadDir, { recursive: true, force: true });
  };

  return { db, files, pages, databases, shares, ...users, cleanup };
}

test("user sharing CRUD: add by email, update role, list available users, and revoke", async () => {
  const fx = await setupFixture();
  try {
    const page = await fx.pages.create(fx.owner, { title: "Shared Spec", mutationId: randomUUID() });

    const initial = await fx.shares.listForPage(fx.owner, page.id);
    assert.deepEqual(initial.users, []);
    assert.equal(initial.publicLink.enabled, false);
    assert.ok(initial.availableUsers.some((u) => u.email === "bob@example.com"));
    assert.ok(!initial.availableUsers.some((u) => u.email === "alice@example.com"));

    // Case-insensitive email lookup
    const added = await fx.shares.shareWithUser(fx.owner, page.id, { email: "BOB@example.com", role: "editor" });
    assert.equal(added.users.length, 1);
    assert.equal(added.users[0]?.userId, fx.collab.userId);
    assert.equal(added.users[0]?.role, "editor");
    assert.ok(!added.availableUsers.some((u) => u.email === "bob@example.com"));

    // Listed for collaborator
    const sharedList = await fx.shares.listSharedWithActor(fx.collab);
    assert.equal(sharedList.length, 1);
    assert.equal(sharedList[0]?.id, page.id);
    assert.equal(sharedList[0]?.shared, true);
    assert.equal(sharedList[0]?.access, "editor");
    assert.equal(sharedList[0]?.ownerName, "Alice Owner");

    // Owner sees isShared flag on page
    const ownerPage = await fx.pages.get(fx.owner, page.id);
    assert.equal(ownerPage.isShared, true);

    // Update role to viewer
    const downgraded = await fx.shares.shareWithUser(fx.owner, page.id, { email: "bob@example.com", role: "viewer" });
    assert.equal(downgraded.users[0]?.role, "viewer");

    // Unknown email -> 404
    await assert.rejects(
      () => fx.shares.shareWithUser(fx.owner, page.id, { email: "nobody@example.com", role: "viewer" }),
      (err: unknown) => err instanceof AppError && err.status === 404 && err.code === "user_not_found",
    );

    // Self-share -> 400
    await assert.rejects(
      () => fx.shares.shareWithUser(fx.owner, page.id, { email: "alice@example.com", role: "editor" }),
      (err: unknown) => err instanceof AppError && err.status === 400 && err.code === "cannot_share_self",
    );

    // Collaborator cannot manage shares
    await assert.rejects(
      () => fx.shares.listForPage(fx.collab, page.id),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );

    // Revoke share
    const removed = await fx.shares.unshareWithUser(fx.owner, page.id, fx.collab.userId);
    assert.deepEqual(removed.users, []);
    assert.deepEqual(await fx.shares.listSharedWithActor(fx.collab), []);
    await assert.rejects(
      () => fx.pages.get(fx.collab, page.id),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
  } finally {
    await fx.cleanup();
  }
});

test("viewer and editor permissions across pages, child pages, databases, history, and files", async () => {
  const fx = await setupFixture();
  try {
    const uploaded = await fx.files.store(
      fx.owner,
      "photo.png",
      new Request("http://localhost/api/files", { method: "POST", body: PNG }),
    );
    const unreferenced = await fx.files.store(
      fx.owner,
      "secret.png",
      new Request("http://localhost/api/files", { method: "POST", body: Buffer.concat([PNG, Buffer.from("secret")]) }),
    );

    const parent = await fx.pages.create(fx.owner, { title: "Project", mutationId: randomUUID() });
    const db = await fx.databases.create(fx.owner, { pageId: parent.id, title: "Tasks", mutationId: randomUUID() });
    const withStatus = await fx.databases.addProperty(fx.owner, db.id, { type: "text", name: "Notes", mutationId: randomUUID() });
    const notesId = withStatus.properties[0]!.id;
    const withRow = await fx.databases.addRow(fx.owner, db.id, { title: "First Task", mutationId: randomUUID() });
    const rowId = withRow.rows[0]!.id;

    const updatedParent = await fx.pages.patch(fx.owner, parent.id, {
      expectedRevision: parent.revision,
      mutationId: randomUUID(),
      content: [
        { id: randomUUID(), type: "paragraph", props: {}, content: [{ type: "text", text: "Shared notes", styles: {} }], children: [] },
        { id: randomUUID(), type: "image", props: { url: fileHref(uploaded.id), caption: "Shot" }, children: [] },
        { id: randomUUID(), type: "database", props: { databaseId: db.id, viewId: "" }, children: [] },
      ],
    });
    const child = await fx.pages.create(fx.owner, { title: "Subpage", parentId: parent.id, mutationId: randomUUID() });

    // Share as viewer
    await fx.shares.shareWithUser(fx.owner, parent.id, { email: "bob@example.com", role: "viewer" });

    // Viewer can read page, child page, history, database, and referenced file
    const vPage = await fx.pages.get(fx.collab, parent.id);
    assert.equal(vPage.access, "viewer");
    const vChild = await fx.pages.get(fx.collab, child.id);
    assert.equal(vChild.access, "viewer");
    const vHistory = await fx.pages.history(fx.collab, parent.id);
    assert.ok(vHistory.length >= 1);
    const vDb = await fx.databases.get(fx.collab, db.id);
    assert.equal(vDb.rows.length, 1);
    const vFileRes = await fx.files.serve(fx.collab, uploaded.id, null);
    assert.equal(vFileRes.status, 200);

    // Viewer CANNOT read unreferenced file in owner's workspace
    await assert.rejects(
      () => fx.files.serve(fx.collab, unreferenced.id, null),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );

    // Viewer CANNOT mutate page, child, or database
    await assert.rejects(
      () => fx.pages.patch(fx.collab, parent.id, { expectedRevision: vPage.revision, mutationId: randomUUID(), title: "Hacked" }),
      (err: unknown) => err instanceof AppError && err.status === 403,
    );
    await assert.rejects(
      () => fx.pages.create(fx.collab, { title: "Blocked", parentId: parent.id, mutationId: randomUUID() }),
      (err: unknown) => err instanceof AppError && err.status === 403,
    );
    await assert.rejects(
      () => fx.databases.patchRow(fx.collab, db.id, rowId, { cells: { [notesId]: "Nope" }, mutationId: randomUUID() }),
      (err: unknown) => err instanceof AppError && err.status === 403,
    );

    // Upgrade to editor
    await fx.shares.shareWithUser(fx.owner, parent.id, { email: "bob@example.com", role: "editor" });

    const edited = await fx.pages.patch(fx.collab, parent.id, {
      expectedRevision: updatedParent.revision + 1, // linkChildPage bumped parent revision once when child was created
      mutationId: randomUUID(),
      title: "Project Edited",
    });
    assert.equal(edited.title, "Project Edited");
    assert.equal(edited.access, "editor");

    // Editor can create a subpage and edit database cells
    const editorChild = await fx.pages.create(fx.collab, { title: "Bob Child", parentId: parent.id, mutationId: randomUUID() });
    assert.equal(editorChild.access, "editor");

    const editedDb = await fx.databases.patchRow(fx.collab, db.id, rowId, {
      cells: { [notesId]: "Updated by Bob" },
      mutationId: randomUUID(),
    });
    assert.equal(editedDb.rows[0]?.cells[notesId], "Updated by Bob");

    // Editor CANNOT favorite, move, trash, or purge owner's page
    await assert.rejects(
      () => fx.pages.patch(fx.collab, parent.id, { expectedRevision: edited.revision + 1, mutationId: randomUUID(), favorite: true }),
      (err: unknown) => err instanceof AppError && err.status === 403,
    );
    await assert.rejects(
      () => fx.pages.trash(fx.collab, parent.id, edited.revision + 1),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );

    // Outsider cannot read anything
    await assert.rejects(
      () => fx.pages.get(fx.outsider, parent.id),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
    await assert.rejects(
      () => fx.databases.get(fx.outsider, db.id),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
  } finally {
    await fx.cleanup();
  }
});

test("public link sharing: token lifecycle, embedded database, file scoping, trash & purge", async () => {
  const fx = await setupFixture();
  try {
    const docImage = await fx.files.store(
      fx.owner,
      "doc-pic.png",
      new Request("http://localhost/api/files", { method: "POST", body: PNG }),
    );
    const cellFile = await fx.files.store(
      fx.owner,
      "cell-pic.png",
      new Request("http://localhost/api/files", { method: "POST", body: Buffer.concat([PNG, Buffer.from("cell")]) }),
    );
    const privateFile = await fx.files.store(
      fx.owner,
      "private.png",
      new Request("http://localhost/api/files", { method: "POST", body: Buffer.concat([PNG, Buffer.from("priv")]) }),
    );

    const page = await fx.pages.create(fx.owner, { title: "Public Handbook", mutationId: randomUUID() });
    const db = await fx.databases.create(fx.owner, { pageId: page.id, title: "Assets", mutationId: randomUUID() });
    const withFiles = await fx.databases.addProperty(fx.owner, db.id, { type: "files", name: "Attachments", mutationId: randomUUID() });
    const filesPropId = withFiles.properties[0]!.id;
    const withRow = await fx.databases.addRow(fx.owner, db.id, { title: "Logo", mutationId: randomUUID() });
    await fx.databases.patchRow(fx.owner, db.id, withRow.rows[0]!.id, {
      cells: { [filesPropId]: [{ id: cellFile.id, name: cellFile.name, mime: cellFile.mime, size: cellFile.size }] },
      mutationId: randomUUID(),
    });

    const patched = await fx.pages.patch(fx.owner, page.id, {
      expectedRevision: page.revision,
      mutationId: randomUUID(),
      content: [
        { id: randomUUID(), type: "paragraph", props: {}, content: [{ type: "text", text: "Hello world", styles: {} }], children: [] },
        { id: randomUUID(), type: "image", props: { url: fileHref(docImage.id) }, children: [] },
        { id: randomUUID(), type: "database", props: { databaseId: db.id, viewId: "" }, children: [] },
      ],
    });

    // Enable public link
    const state1 = await fx.shares.setPublicShare(fx.owner, page.id, { enabled: true });
    assert.equal(state1.publicLink.enabled, true);
    const token1 = state1.publicLink.token!;
    assert.ok(token1.length >= 24);
    assert.equal(state1.publicLink.path, publicPagePath(token1));

    // Fetch public payload
    const pub = await fx.shares.getPublicPage(token1);
    assert.equal(pub.page.title, "Public Handbook");
    assert.equal(pub.databases[db.id]?.title, "Assets");
    assert.equal(pub.databases[db.id]?.rows[0]?.title, "Logo");
    const imgBlock = pub.page.content.find((b) => b.type === "image");
    assert.equal(imgBlock?.props.url, publicFileHref(token1, docImage.id));

    // Referenced files in both page blocks and database cells are served
    const resDoc = await fx.shares.servePublicFile(token1, docImage.id, null, false);
    assert.equal(resDoc.status, 200);
    const resCell = await fx.shares.servePublicFile(token1, cellFile.id, null, true);
    assert.equal(resCell.status, 200);
    assert.match(resCell.headers.get("content-disposition") ?? "", /^attachment;/);

    // Unreferenced workspace file is refused
    await assert.rejects(
      () => fx.shares.servePublicFile(token1, privateFile.id, null, false),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );

    // Reset link mints a new token and invalidates the old one
    const state2 = await fx.shares.setPublicShare(fx.owner, page.id, { enabled: true, regenerate: true });
    const token2 = state2.publicLink.token!;
    assert.notEqual(token2, token1);
    await assert.rejects(
      () => fx.shares.getPublicPage(token1),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
    assert.equal((await fx.shares.getPublicPage(token2)).page.id, page.id);

    // Disable revokes token2; re-enable mints token3
    await fx.shares.setPublicShare(fx.owner, page.id, { enabled: false });
    await assert.rejects(
      () => fx.shares.getPublicPage(token2),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
    const state3 = await fx.shares.setPublicShare(fx.owner, page.id, { enabled: true });
    assert.notEqual(state3.publicLink.token, token2);

    // Share with Bob too so purge cleans up both page_shares and public_shares
    await fx.shares.shareWithUser(fx.owner, page.id, { email: "bob@example.com", role: "viewer" });

    // Trashing immediately disables public access; purging cleans up share rows
    await fx.pages.trash(fx.owner, page.id, patched.revision);
    await assert.rejects(
      () => fx.shares.getPublicPage(state3.publicLink.token!),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
    await fx.pages.purge(fx.owner, page.id);
    const leftPublic = await fx.db.transaction((sql) => sql.query("SELECT * FROM public_shares WHERE page_id=$1", [page.id]));
    const leftUser = await fx.db.transaction((sql) => sql.query("SELECT * FROM page_shares WHERE page_id=$1", [page.id]));
    assert.equal(leftPublic.length, 0);
    assert.equal(leftUser.length, 0);
  } finally {
    await fx.cleanup();
  }
});

test("live sync digest and watched list react to shared page changes", async () => {
  const fx = await setupFixture();
  try {
    const page = await fx.pages.create(fx.owner, { title: "Synced Shared", mutationId: randomUUID() });
    const beforeShare = await fx.db.transaction((sql) => stamp(sql, fx.collab.workspaceId, fx.collab.userId));

    await fx.shares.shareWithUser(fx.owner, page.id, { email: "bob@example.com", role: "viewer" });
    const afterShare = await fx.db.transaction((sql) => stamp(sql, fx.collab.workspaceId, fx.collab.userId));
    assert.equal(afterShare.pages.live, beforeShare.pages.live + 1);

    const edited = await fx.pages.patch(fx.owner, page.id, {
      expectedRevision: page.revision,
      mutationId: randomUUID(),
      title: "Synced Updated",
    });
    const syncAnswer = await fx.pages.sync(fx.collab, [page.id]);
    assert.equal(syncAnswer.pages.length, 1);
    assert.equal(syncAnswer.pages[0]?.title, "Synced Updated");
    assert.equal(syncAnswer.pages[0]?.revision, edited.revision);
    assert.equal(syncAnswer.pages[0]?.access, "viewer");

    // Role change moves stamp
    const beforeRole = syncAnswer.stamp;
    await fx.shares.shareWithUser(fx.owner, page.id, { email: "bob@example.com", role: "editor" });
    const afterRole = await fx.db.transaction((sql) => stamp(sql, fx.collab.workspaceId, fx.collab.userId));
    assert.notDeepEqual(afterRole, beforeRole);
  } finally {
    await fx.cleanup();
  }
});

test("proxy public share matcher admits only GET/HEAD on valid public share routes", () => {
  const token = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  const fileId = randomUUID();

  assert.equal(isPublicSharePath(`/share/${token}`, "GET"), true);
  assert.equal(isPublicSharePath(`/share/${token}`, "HEAD"), true);
  assert.equal(isPublicSharePath(`/share/${token}`, "POST"), false);
  assert.equal(isPublicSharePath("/share", "GET"), false);
  assert.equal(isPublicSharePath("/share/short", "GET"), false);

  assert.equal(isPublicSharePath(`/api/public/pages/${token}`, "GET"), true);
  assert.equal(isPublicSharePath(`/api/public/pages/${token}/files/${fileId}`, "GET"), true);
  assert.equal(isPublicSharePath(`/api/public/pages/${token}`, "DELETE"), false);
  assert.equal(isPublicSharePath(`/api/pages/${fileId}`, "GET"), false);
});

test("shared editor can save full draft payload without changing owner fields, and stale favorite returns 409", async () => {
  const fx = await setupFixture();
  try {
    const created = await fx.pages.create(fx.owner, { title: "Draft Page", mutationId: randomUUID() });
    await fx.shares.shareWithUser(fx.owner, created.id, { email: "bob@example.com", role: "editor" });

    // 1. Collaborator sends full browser draft-sync payload with unchanged favorite: false
    const collabView1 = await fx.pages.get(fx.collab, created.id);
    const saved1 = await fx.pages.patch(fx.collab, created.id, {
      title: "Draft Page Edited",
      icon: collabView1.icon,
      content: [
        { id: randomUUID(), type: "paragraph", props: {}, content: [{ type: "text", text: "Hello from Bob", styles: {} }], children: [] },
      ],
      favorite: false,
      expectedRevision: collabView1.revision,
      mutationId: randomUUID(),
    });
    assert.equal(saved1.title, "Draft Page Edited");
    assert.equal(saved1.favorite, false);

    const ownerRead1 = await fx.pages.get(fx.owner, created.id);
    assert.equal(ownerRead1.title, "Draft Page Edited");
    assert.equal(ownerRead1.content[0]?.type, "paragraph");

    // 2. Collaborator attempting to change favorite (false -> true) is rejected with 403
    await assert.rejects(
      () => fx.pages.patch(fx.collab, created.id, {
        title: "Should fail",
        favorite: true,
        expectedRevision: saved1.revision,
        mutationId: randomUUID(),
      }),
      (err: unknown) => err instanceof AppError && err.status === 403 && err.message === "Only the page owner can move or favourite a shared page.",
    );

    // 3. Collaborator attempting to change parentId is rejected with 403
    const otherParent = await fx.pages.create(fx.owner, { title: "Other Parent", mutationId: randomUUID() });
    await assert.rejects(
      () => fx.pages.patch(fx.collab, created.id, {
        parentId: otherParent.id,
        expectedRevision: saved1.revision,
        mutationId: randomUUID(),
      }),
      (err: unknown) => err instanceof AppError && err.status === 403 && err.message === "Only the page owner can move or favourite a shared page.",
    );

    // 4. Owner stars the page (bumping revision); collaborator with stale revision + old favorite gets 409, not 403
    const starred = await fx.pages.patch(fx.owner, created.id, {
      favorite: true,
      expectedRevision: saved1.revision,
      mutationId: randomUUID(),
    });
    assert.equal(starred.favorite, true);
    await assert.rejects(
      () => fx.pages.patch(fx.collab, created.id, {
        title: "Stale edit",
        icon: saved1.icon,
        content: saved1.content,
        favorite: false,
        expectedRevision: saved1.revision,
        mutationId: randomUUID(),
      }),
      (err: unknown) => err instanceof AppError && err.status === 409 && err.code === "revision_conflict",
    );

    // 5. After reloading, collaborator sends full payload matching favorite: true and succeeds
    const collabView2 = await fx.pages.get(fx.collab, created.id);
    assert.equal(collabView2.favorite, true);
    const saved2 = await fx.pages.patch(fx.collab, created.id, {
      title: "Draft Page Starred Edit",
      icon: collabView2.icon,
      content: collabView2.content,
      favorite: true,
      expectedRevision: collabView2.revision,
      mutationId: randomUUID(),
    });
    assert.equal(saved2.title, "Draft Page Starred Edit");
    assert.equal(saved2.favorite, true);

    // 6. Collaborator attempting to unstar (true -> false) is rejected with 403
    await assert.rejects(
      () => fx.pages.patch(fx.collab, created.id, {
        favorite: false,
        expectedRevision: saved2.revision,
        mutationId: randomUUID(),
      }),
      (err: unknown) => err instanceof AppError && err.status === 403 && err.message === "Only the page owner can move or favourite a shared page.",
    );

    const ownerRead2 = await fx.pages.get(fx.owner, created.id);
    assert.equal(ownerRead2.title, "Draft Page Starred Edit");
    assert.equal(ownerRead2.favorite, true);
  } finally {
    await fx.cleanup();
  }
});

test("owner can view files uploaded by a shared editor into the shared page, not unrelated files", async () => {
  const fx = await setupFixture();
  try {
    const sharedPage = await fx.pages.create(fx.owner, { title: "Media Share", mutationId: randomUUID() });
    await fx.shares.shareWithUser(fx.owner, sharedPage.id, { email: "bob@example.com", role: "editor" });

    const collabFile = await fx.files.store(
      fx.collab,
      "collab-shot.png",
      new Request("http://localhost/api/files", { method: "POST", body: PNG }),
    );
    const collabPrivate = await fx.files.store(
      fx.collab,
      "collab-private.png",
      new Request("http://localhost/api/files", { method: "POST", body: Buffer.concat([PNG, Buffer.from("private")]) }),
    );

    await fx.pages.patch(fx.collab, sharedPage.id, {
      expectedRevision: sharedPage.revision,
      mutationId: randomUUID(),
      content: [
        { id: randomUUID(), type: "image", props: { url: fileHref(collabFile.id), caption: "From Bob" }, children: [] },
      ],
    });

    const ownerFileRes = await fx.files.serve(fx.owner, collabFile.id, null);
    assert.equal(ownerFileRes.status, 200);

    await assert.rejects(
      () => fx.files.serve(fx.owner, collabPrivate.id, null),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
  } finally {
    await fx.cleanup();
  }
});

test("adoptedRemote adopts a role upgrade at the same revision", async () => {
  const fx = await setupFixture();
  try {
    const created = await fx.pages.create(fx.owner, { title: "Role Upgrade", mutationId: randomUUID() });
    await fx.shares.shareWithUser(fx.owner, created.id, { email: "bob@example.com", role: "viewer" });

    const asViewer = await fx.pages.get(fx.collab, created.id);
    assert.equal(asViewer.access, "viewer");
    const syncState = initialSync(asViewer);

    await fx.shares.shareWithUser(fx.owner, created.id, { email: "bob@example.com", role: "editor" });
    const asEditor = await fx.pages.get(fx.collab, created.id);
    assert.equal(asEditor.revision, asViewer.revision);
    assert.equal(asEditor.access, "editor");

    const adopted = adoptedRemote(syncState, asEditor);
    assert.ok(adopted, "expected adoptedRemote to accept role change at the same revision");
    assert.equal(adopted.persisted.access, "editor");
  } finally {
    await fx.cleanup();
  }
});
