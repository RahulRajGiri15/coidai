// Brand logos for the connector library. The marks come from the open
// "Simple Icons" set (CC0); each stays the trademark of its owner and is shown
// only to say which service a connector talks to. A connector without a logo
// here shows its first letter instead.

import {
  siNotion, siLinear, siAtlassian, siFigma, siAirtable, siClickup, siDropbox, siIntercom, siStripe, siPaypal,
  siSentry, siVercel, siSupabase, siWebflow, siHuggingface, siCloudflare, siModelcontextprotocol,
} from "simple-icons";

const one = (icon) => ({ parts: [{ d: icon.path, fill: `#${icon.hex}` }], light: lightness(icon.hex) > 0.6 });

// How bright a colour is, to choose a tile it can be seen on.
function lightness(hex) {
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export const LOGOS = {
  notion: one(siNotion),
  linear: one(siLinear),
  atlassian: one(siAtlassian),
  figma: one(siFigma),
  airtable: one(siAirtable),
  clickup: one(siClickup),
  dropbox: one(siDropbox),
  intercom: one(siIntercom),
  stripe: one(siStripe),
  paypal: one(siPaypal),
  sentry: one(siSentry),
  vercel: one(siVercel),
  supabase: one(siSupabase),
  webflow: one(siWebflow),
  huggingface: one(siHuggingface),
  "cloudflare-docs": one(siCloudflare),
  // Microsoft's mark is four plain squares.
  "microsoft-learn": {
    light: false,
    parts: [
      { d: "M1 1h10.5v10.5H1z", fill: "#F25022" },
      { d: "M12.5 1H23v10.5H12.5z", fill: "#7FBA00" },
      { d: "M1 12.5h10.5V23H1z", fill: "#00A4EF" },
      { d: "M12.5 12.5H23V23H12.5z", fill: "#FFB900" },
    ],
  },
  // Files and Memory are the MCP project's own connectors.
  files: one(siModelcontextprotocol),
  memory: one(siModelcontextprotocol),
};
