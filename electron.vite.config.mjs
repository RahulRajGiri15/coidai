import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";

// The packaged window may only load its own files: no remote scripts.
const contentPolicy = () => ({
  name: "coid-content-policy",
  apply: "build",
  transformIndexHtml: (html) =>
    html.replace(
      "<head>",
      `<head>\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'" />`
    ),
});

export default defineConfig({
  main: {
    build: { lib: { entry: "src/main/index.mjs", formats: ["es"] } },
  },
  preload: {
    build: {
      lib: { entry: "src/preload/index.mjs", formats: ["cjs"] },
      rollupOptions: { output: { entryFileNames: "[name].cjs" } },
    },
  },
  renderer: {
    plugins: [react(), contentPolicy()],
  },
});
