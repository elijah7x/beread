import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  define: {
    __ENABLE_PERF_PROBE__: "false",
  },
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    // Export embeds the real KaTeX and app stylesheets (imported with ?raw),
    // so tests need their content instead of Vitest's empty CSS stub.
    css: { include: [/katex\.min\.css/, /[\\/]src[\\/]styles[\\/][^?]+\.css\?raw$/] },
  },
});
