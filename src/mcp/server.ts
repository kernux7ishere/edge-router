import { dispatchSearch } from "@/search/dispatcher";
import { fetchWithJinaReader } from "@/search/jina";
import { PROVIDER_REGISTRY } from "@/config/providers";
import type { EnvBindings } from "@/types/provider";

/**
 * Tools exposed by the EdgeRouter MCP Server
 */
export const MCP_TOOLS_LIST = [
  {
    name: "web_search",
    description: "Real-time web search via SearXNG, Tavily, Serper, Brave, or DuckDuckGo",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Number of results (1-10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description: "Extracts and converts any web page into clean structured Markdown",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL of the page to extract" },
      },
      required: ["url"],
    },
  },
  {
    name: "list_providers",
    description: "Lists all built-in providers and models registered in EdgeRouter",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

export async function executeMcpTool(
  name: string,
  args: Record<string, any>,
  env: EnvBindings
): Promise<any> {
  switch (name) {
    case "web_search": {
      const searchRes = await dispatchSearch({ query: args.query, limit: args.limit || 5 }, env);
      // P1-S15: an all-provider outage must not look like "no results".
      if (searchRes.all_failed) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: searchRes.error, errors: searchRes.errors }, null, 2) }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(searchRes.results, null, 2),
          },
        ],
      };
    }

    case "web_fetch": {
      const page = await fetchWithJinaReader(args.url);
      return {
        content: [
          {
            type: "text",
            text: page.content,
          },
        ],
      };
    }

    case "list_providers": {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(PROVIDER_REGISTRY, null, 2),
          },
        ],
      };
    }

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

export function handleMcpSse(_env: EnvBindings): Response {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  (async () => {
    const endpointEvent = `event: endpoint\ndata: /api/mcp/messages\n\n`;
    await writer.write(encoder.encode(endpointEvent));

    const toolsEvent = `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: {},
    })}\n\n`;
    await writer.write(encoder.encode(toolsEvent));
  })();

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
