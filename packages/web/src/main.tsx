import { createRoot } from "react-dom/client";
import { App } from "./app";
import "@excalidraw/excalidraw/index.css";
import "./style.css";

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH: string;
  }
}

window.EXCALIDRAW_ASSET_PATH = "/";

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(<App />);
