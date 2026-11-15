import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  root: "web", base: "/admin/", plugins: [react()], envDir: false,
  build: { outDir: "../dist/web", emptyOutDir: true, sourcemap: false },
});
