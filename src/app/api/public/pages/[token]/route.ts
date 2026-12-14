import { publicApi } from "@/server/http";
import { getShares } from "@/server/runtime";

type Context = { params: Promise<{ token: string }> };
export const runtime = "nodejs";

export async function GET(request: Request, context: Context) {
  return publicApi(request, async () => {
    const { token } = await context.params;
    return (await getShares()).getPublicPage(token);
  });
}
