import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// The gateway has no CORS, so the browser talks to this dev server only and it forwards:
//   /api/*  -> http://127.0.0.1:3000/*   (REST)
//   /ws     -> ws://127.0.0.1:3000/ws    (the gateway matches the path exactly, so no rewrite)
// strictPort: SIWE binds the signed message to "localhost:5173" (the gateway's SIWE_DOMAIN); on another port
// every sign-in would be refused, so Vite must fail rather than move to 5174.
export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:3000", rewrite: (path) => path.replace(/^\/api/, "") },
      "/ws": { target: "ws://127.0.0.1:3000", ws: true },
    },
  },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
