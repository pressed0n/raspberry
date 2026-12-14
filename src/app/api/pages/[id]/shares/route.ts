import { api, pageId, readBody } from "@/server/http";
import { getShares } from "@/server/runtime";

type Context = { params: Promise<{ id: string }> };
export const runtime = "nodejs";

export async function GET(request: Request, context: Context) {
  return api(request, async ({ actor }) => (await getShares()).listForPage(actor, pageId((await context.params).id)));
}

export async function POST(request: Request, context: Context) {
  return api(request, async ({ actor }) => (await getShares()).shareWithUser(actor, pageId((await context.params).id), await readBody(request)));
}
