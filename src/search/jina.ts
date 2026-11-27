import type { WebFetchResponse } from "@/types/search";

/**
 * Jina Reader driver (converts URLs into clean Markdown).
 */
export async function fetchWithJinaReader(targetUrl: string): Promise<WebFetchResponse> {
  const cleanTarget = targetUrl.trim();
  const jinaUrl = `https://r.jina.ai/${cleanTarget}`;

  const res = await fetch(jinaUrl, {
    headers: {
      Accept: "text/markdown",
      "X-Return-Format": "markdown",
      "User-Agent": "EdgeRouter/1.0",
    },
  });

  if (!res.ok) {
    throw new Error(`Jina Reader HTTP error ${res.status}`);
  }

  const markdownContent = await res.text();
  const firstLine = markdownContent.split("\n")[0] || "Web Content";
  const title = firstLine.replace(/^#+\s*/, "").slice(0, 80);

  return {
    url: cleanTarget,
    title,
    content: markdownContent,
    status: res.status,
  };
}
