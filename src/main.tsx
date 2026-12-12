import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import ClockApp from "./clock/ClockApp";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* The time clock tablet gets its own screen with no menu and no login (see src/clock). */}
    {window.location.pathname.replace(/\/+$/, "") === "/clock" ? (
      <ClockApp />
    ) : (
      <BrowserRouter>
        <App />
      </BrowserRouter>
    )}
  </StrictMode>,
);
