import type { Catalog } from "./index.js";

/** Words the formatting helpers need: how long ago, and "never". */
export const en = {
  never: "never",
  agoSeconds: "{count}s ago",
  agoMinutes: "{count}m ago",
  agoHours: "{count}h ago",
  agoDays: "{count}d ago",
  none: "—",
} satisfies Catalog;
