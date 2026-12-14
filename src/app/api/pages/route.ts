import { api, readBody } from "@/server/http";
import { getService, getShares } from "@/server/runtime";
export const runtime = "nodejs";
export async function GET(request: Request) {
  return api(request, async ({ actor }) => {
    const url = new URL(request.url);
    const trash = url.searchParams.get("trash") === "1";
    const query = url.searchParams.get("q") ?? "";
    const pages = await (await getService()).list(actor, { trash, query });
    if (trash) return { pages };
    const shared = await (await getShares()).listSharedWithActor(actor, query);
    return { pages, shared };
  });
}
export async function POST(request: Request) { return api(request, async ({ actor }) => ({ page: await (await getService()).create(actor, await readBody(request)) })); }
