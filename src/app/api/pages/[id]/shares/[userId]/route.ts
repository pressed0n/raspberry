import { api, pageId } from "@/server/http";
import { getShares } from "@/server/runtime";

type Context = { params: Promise<{ id: string; userId: string }> };
export const runtime = "nodejs";

export async function DELETE(request: Request, context: Context) {
  return api(request, async ({ actor }) => {
    const { id, userId } = await context.params;
    return (await getShares()).unshareWithUser(actor, pageId(id), pageId(userId));
  });
}
