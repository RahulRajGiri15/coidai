// The connector library: well-known connectors a user can add with one click.
//
// Every online address here was checked on 2026-12-12: it answers as an MCP
// server, and where it asks for a sign-in, it lets any app register for one.
// Services that only let approved apps sign in (GitHub, Slack, Google's Gmail
// and Drive, Asana, Box, HubSpot) are left out, because adding them would fail.
// "signIn" entries open the service's own login page in the browser.

const online = (id, name, about, url, signIn = true) => ({ id, name, about, kind: "url", url, signIn, group: "online" });
const local = (id, name, about, program, args, extra = {}) => ({ id, name, about, kind: "command", program, args, signIn: false, group: "local", ...extra });

export const LIBRARY = [
  online("notion", "Notion", "Search, read and write your Notion pages.", "https://mcp.notion.com/mcp"),
  online("linear", "Linear", "Find, create and update issues and projects.", "https://mcp.linear.app/mcp"),
  online("atlassian", "Jira and Confluence", "Work with Jira issues and Confluence pages.", "https://mcp.atlassian.com/v1/mcp"),
  online("canva", "Canva", "Find and create Canva designs.", "https://mcp.canva.com/mcp"),
  online("figma", "Figma", "Read designs and their details from Figma.", "https://mcp.figma.com/mcp"),
  online("airtable", "Airtable", "Read and change records in your bases.", "https://mcp.airtable.com/mcp"),
  online("monday", "monday.com", "Work with boards, items and updates.", "https://mcp.monday.com/mcp"),
  online("clickup", "ClickUp", "Find and manage tasks and docs.", "https://mcp.clickup.com/mcp"),
  online("dropbox", "Dropbox", "Search and read your Dropbox files.", "https://mcp.dropbox.com/mcp"),
  online("intercom", "Intercom", "Look up customer conversations and contacts.", "https://mcp.intercom.com/mcp"),
  online("stripe", "Stripe", "Look up payments, customers and Stripe docs.", "https://mcp.stripe.com"),
  online("paypal", "PayPal", "Look up invoices, payments and orders.", "https://mcp.paypal.com/mcp"),
  online("sentry", "Sentry", "Look into errors and issues in your apps.", "https://mcp.sentry.dev/mcp"),
  online("vercel", "Vercel", "See projects, deployments and their logs.", "https://mcp.vercel.com"),
  online("supabase", "Supabase", "Manage Supabase projects and databases.", "https://mcp.supabase.com/mcp"),
  online("webflow", "Webflow", "Manage Webflow sites and their content.", "https://mcp.webflow.com/mcp"),
  online("context7", "Context7", "Up-to-date documentation for code libraries.", "https://mcp.context7.com/mcp", false),
  online("deepwiki", "DeepWiki", "Explains public GitHub projects.", "https://mcp.deepwiki.com/mcp", false),
  online("exa", "Exa search", "Web search made for AI assistants.", "https://mcp.exa.ai/mcp", false),
  online("huggingface", "Hugging Face", "Search models, datasets and papers.", "https://huggingface.co/mcp", false),
  online("microsoft-learn", "Microsoft Learn", "Search Microsoft's official documentation.", "https://learn.microsoft.com/api/mcp", false),
  online("cloudflare-docs", "Cloudflare Docs", "Search Cloudflare's documentation.", "https://docs.mcp.cloudflare.com/mcp", false),
  local("files", "Files", "Read and write files in one folder you choose.", "npx", ["-y", "@modelcontextprotocol/server-filesystem@2.4.3"], { needsFolder: true }),
  local("memory", "Memory", "Lets the assistant remember facts between chats.", "npx", ["-y", "@modelcontextprotocol/server-memory@2.2.3"]),
  local("browser", "Browser", "Opens and reads web pages in a real browser.", "npx", ["-y", "@playwright/mcp@0.0.87"]),
];

export const findLibraryEntry = (id) => LIBRARY.find((entry) => entry.id === id) || null;
