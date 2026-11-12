import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The `@/*` alias of tsconfig, so tests can render components that import `@/lib/...`.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  esbuild: { jsx: "automatic" },
});
