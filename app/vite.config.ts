import { defineConfig } from "vite";

// Tauri expects a fixed dev port and serves dist/ in release
export default defineConfig({
  clearScreen: false,
  // tokens.css comes from the design system folder next to app/ (kept out of git)
  server: { port: 1420, strictPort: true, fs: { allow: [".."] } },
  build: { target: "es2022", outDir: "dist", emptyOutDir: true },
});
