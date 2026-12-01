import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import path from "node:path";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "./src"),
      "@web": path.resolve(rootDir, "./web/src"),
      "cloudflare:sockets": path.resolve(rootDir, "./tests/stubs/cloudflare-sockets.ts"),
    },
  },
  test: {
    environment: "node",
    globals: true,
  },
});
