import "@rainbow-me/rainbowkit/styles.css";
import "./styles.css";
import { RainbowKitProvider } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { App } from "./App";
import { AuthProvider } from "./auth";
import { wagmiConfig } from "./wagmi";

// Sign-in is bound to the host "localhost:5173" (the gateway's SIWE_DOMAIN), and Vite prints the address as
// 127.0.0.1. Opened there, every sign-in would be refused, so move to localhost first.
if (window.location.hostname === "127.0.0.1") {
  window.location.replace(window.location.href.replace("//127.0.0.1", "//localhost"));
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <RainbowKitProvider>
            <App />
          </RainbowKitProvider>
        </AuthProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
