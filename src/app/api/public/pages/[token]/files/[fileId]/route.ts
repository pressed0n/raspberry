import { publicApi } from "@/server/http";
import { getShares } from "@/server/runtime";

type Context = { params: Promise<{ token: string; fileId: string }> };
export const runtime = "nodejs";

export async function GET(request: Request, context: Context) {
  return publicApi(request, async () => {
    const { token, fileId } = await context.params;
    const download = new URL(request.url).searchParams.has("download");
    return (await getShares()).servePublicFile(token, fileId, request.headers.get("range"), download);
  });
}
