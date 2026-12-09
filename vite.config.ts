import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;

function stripKatexLegacyFonts(): Plugin {
  return {
    name: "strip-katex-legacy-fonts",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      const cleanId = id.split("?")[0];
      if (!/[\\/]katex[\\/]dist[\\/]katex(?:\.min)?\.css$/.test(cleanId)) {
        return null;
      }
      const stripped = code.replace(
        /,\s*url\(\s*["']?[^)"']*\.(?:woff|ttf)(?:[?#][^)"']*)?["']?\s*\)\s*format\(\s*["'](?:woff|truetype)["']\s*\)/gi,
        ""
      );
      return stripped === code ? null : { code: stripped, map: null };
    },
  };
}

export default defineConfig(({ command }) => ({
  define: {
    __ENABLE_PERF_PROBE__: JSON.stringify(
      command === "serve" || process.env.BEREAD_PERF_PROBE === "1"
    ),
  },
  plugins: [stripKatexLegacyFonts(), react()],
  clearScreen: false,
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
    dedupe: ["katex"],
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target:
      process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari16",
    minify: !process.env.TAURI_ENV_DEBUG ? ("esbuild" as const) : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/]katex[\\/]/.test(id)) {
            return "katex";
          }
          if (
            /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)
          ) {
            return "vendor-react";
          }
          if (/[\\/]node_modules[\\/]yaml[\\/]/.test(id)) {
            return "yaml";
          }
        },
      },
    },
  },
}));
