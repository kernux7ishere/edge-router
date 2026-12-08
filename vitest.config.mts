import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Automatic JSX runtime, same as the production Vite build (tests/browser
  // renders React components).
  plugins: [react()],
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
    // `tests/browser` renders React in jsdom (its own tsconfig); keep it in the
    // suite without pulling DOM types into the Workers code.
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
  },
});
