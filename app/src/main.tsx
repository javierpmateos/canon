import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// Tipografías locales (sin depender de Google Fonts en el momento de la demo).
import "@fontsource/fraunces/400.css";
import "@fontsource/fraunces/400-italic.css";
import "@fontsource/fraunces/700.css";
import "@fontsource/newsreader/400.css";
import "@fontsource/newsreader/400-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/600.css";
import "@fontsource/bricolage-grotesque/400.css";
import "@fontsource/bricolage-grotesque/700.css";
import "@fontsource/bricolage-grotesque/800.css";
// Ouroboros: Bitcount + Hubot Sans + Kode Mono
import "@fontsource-variable/bitcount-prop-single/full.css";
import "@fontsource-variable/hubot-sans/wdth.css";
import "@fontsource-variable/kode-mono/index.css";

import "./themes/base.css";
import "./themes/notag.css";
import "./themes/telar.css";
import "./themes/ouroboros.css";
import "./themes/ouroboros-fonts.css";

import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
