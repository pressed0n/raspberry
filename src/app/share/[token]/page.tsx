import type { Metadata } from "next";
import PublicPageView from "@/components/public-page";
import { getShares } from "@/server/runtime";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
  try {
    const { page } = await (await getShares()).getPublicPage(token);
    return { title: `${page.title || "Untitled"} — Raspberry` };
  } catch {
    return { title: "Shared page — Raspberry" };
  }
}

export default async function PublicSharePage({ params }: Props) {
  const { token } = await params;
  return <PublicPageView token={token} />;
}
