import type { ClientStore } from "@crm/client";

import type { ApiTransport } from "../transport.js";

/**
 * The two handles every action needs: the device's database and the API.
 *
 * Null until boot has opened them, and an action that finds either null does nothing rather
 * than throwing — the same guard the single-file app had, in one place instead of forty.
 * Kept in an object rather than two exported `let`s because an ES module cannot reassign a
 * binding it imported.
 */
export const runtime: { store: ClientStore | null; transport: ApiTransport | null } = {
  store: null,
  transport: null,
};

