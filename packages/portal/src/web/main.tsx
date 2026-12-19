import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { PortalProvider } from "./store";
import "./styles.css";
import { registerServiceWorker } from "./pwa";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root が見つかりません");

createRoot(rootEl).render(
  <StrictMode>
    <PortalProvider>
      <App />
    </PortalProvider>
  </StrictMode>,
);

registerServiceWorker();
