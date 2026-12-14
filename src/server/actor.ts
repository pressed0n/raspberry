import { LOCAL_USER_ID, LOCAL_WORKSPACE_ID, type Sql } from "./database";

export type Actor = { userId: string; workspaceId: string; clientId: string };
export const localActor = (clientId = "browser"): Actor => ({ userId: LOCAL_USER_ID, workspaceId: LOCAL_WORKSPACE_ID, clientId });

export class AppError extends Error {
  /* `details` is the error's *argument*, not its decoration: a refusal that says "3
     cells hold values this type cannot read" has to hand the client the 3, or the
     client can only print a sentence and hope. It travels in the envelope beside code
     and message; nothing else in the service reads it, so adding it later to another
     error costs no refactor. */
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

export async function access(sql: Sql, actor: Actor, write = false) {
  const [membership] = await sql.query("SELECT role FROM memberships WHERE user_id=$1 AND workspace_id=$2", [actor.userId, actor.workspaceId]);
  if (!membership || (write && membership.role === "viewer")) throw new AppError(403, "forbidden", "You do not have permission for this workspace.");
  return String(membership.role) as "owner" | "editor" | "viewer";
}
