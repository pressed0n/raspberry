import { api, pageId, readBody } from "@/server/http";
import { getShares } from "@/server/runtime";

type Context = { params: Promise<{ id: string }> };
export const runtime = "nodejs";

export async function PATCH(request: Request, context: Context) {
  return api(request, async ({ actor }) => (await getShares()).setPublicShare(actor, pageId((await context.params).id), await readBody(request)));
}
