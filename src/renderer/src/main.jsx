import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/figtree";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";
import "./app.css";
import App from "./App.jsx";

// Styles that hide things until the app opens them only apply once it runs.
document.documentElement.classList.add("js");

createRoot(document.getElementById("root")).render(<App />);
