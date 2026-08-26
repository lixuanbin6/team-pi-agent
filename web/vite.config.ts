import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  root: resolve(import.meta.dirname),
  base: "/ui/",
  plugins: [react()],
  build: { outDir: resolve(import.meta.dirname, "../dist/ui"), emptyOutDir: true },
  server: { port: 9801, proxy: { "/api": { target: "http://localhost:9800", rewrite: (p) => p.slice(4) } } },
});
