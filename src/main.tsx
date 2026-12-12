import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import ClockApp from "./clock/ClockApp";
import "./styles.css";

const isClock = window.location.pathname.replace(/\/+$/, "") === "/clock";
if (isClock) {
  // Lets the tablet install /clock as its own full-screen app (no address bar), to pin with Android screen pinning.
  const link = document.createElement("link");
  link.rel = "manifest";
  link.href = "/clock.webmanifest";
  document.head.appendChild(link);
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* The time clock tablet gets its own screen with no menu and no login (see src/clock). */}
    {isClock ? (
      <ClockApp />
    ) : (
      <BrowserRouter>
        <App />
      </BrowserRouter>
    )}
  </StrictMode>,
);
