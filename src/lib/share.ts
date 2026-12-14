import { z } from "zod";
import type { DatabasePayload } from "./database/types";
import type { DocumentBlock, PageIcon } from "./document";

export type ShareRole = "viewer" | "editor";
export type PageAccessRole = "owner" | "editor" | "viewer";

export type PageShareUser = {
  userId: string;
  email: string;
  displayName: string;
  role: ShareRole;
  createdAt: string;
};

export type AvailableUser = {
  userId: string;
  email: string;
  displayName: string;
};

export type PageShareState = {
  pageId: string;
  users: PageShareUser[];
  availableUsers: AvailableUser[];
  publicLink: {
    enabled: boolean;
    token: string | null;
    path: string | null;
  };
};

export type PublicPageData = {
  id: string;
  title: string;
  icon: PageIcon;
  content: DocumentBlock[];
  updatedAt: string;
  wordCount: number;
};

export type PublicPagePayload = {
  page: PublicPageData;
  databases: Record<string, DatabasePayload>;
};

export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function isValidShareToken(token: string): boolean {
  return SHARE_TOKEN_RE.test(token);
}

export function publicPagePath(token: string): string {
  return `/share/${encodeURIComponent(token)}`;
}

export function publicApiPath(token: string): string {
  return `/api/public/pages/${encodeURIComponent(token)}`;
}

export function publicFileHref(token: string, fileId: string): string {
  return `/api/public/pages/${encodeURIComponent(token)}/files/${encodeURIComponent(fileId)}`;
}

const FILE_URL_RE = /^\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MEDIA_TYPES = new Set(["image", "video", "audio", "file"]);

export function extractDatabaseIds(blocks: readonly DocumentBlock[]): string[] {
  const found = new Set<string>();
  const walk = (items: readonly DocumentBlock[]) => {
    for (const block of items) {
      if (block.type === "database" && typeof block.props.databaseId === "string" && block.props.databaseId) {
        found.add(block.props.databaseId);
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(blocks);
  return [...found];
}

export function extractBlockFileIds(blocks: readonly DocumentBlock[]): string[] {
  const found = new Set<string>();
  const walk = (items: readonly DocumentBlock[]) => {
    for (const block of items) {
      if (MEDIA_TYPES.has(block.type) && typeof block.props.url === "string") {
        const match = FILE_URL_RE.exec(block.props.url);
        if (match?.[1]) found.add(match[1]);
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(blocks);
  return [...found];
}

export function rewritePublicFileUrls(blocks: readonly DocumentBlock[], token: string): DocumentBlock[] {
  return blocks.map((block) => {
    const children = block.children?.length ? rewritePublicFileUrls(block.children, token) : [];
    if (MEDIA_TYPES.has(block.type) && typeof block.props.url === "string") {
      const match = FILE_URL_RE.exec(block.props.url);
      if (match?.[1]) {
        return {
          ...block,
          props: { ...block.props, url: publicFileHref(token, match[1]) },
          children,
        };
      }
    }
    return { ...block, children };
  });
}

export const shareUserInputSchema = z.object({
  email: z.string().trim().email(),
  role: z.enum(["viewer", "editor"]).default("editor"),
}).strict();

export const publicShareInputSchema = z.object({
  enabled: z.boolean(),
  regenerate: z.boolean().optional(),
}).strict();
