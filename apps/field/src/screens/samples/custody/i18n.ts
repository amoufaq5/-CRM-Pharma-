import { defineMessages, type Params } from "../../../i18n/index.js";
import { ar } from "./i18n.ar.js";
import { en } from "./i18n.en.js";

export const { t, th } = defineMessages("custody", en, ar);

type Key = keyof typeof en;

/**
 * A key built from a server value — `kind_short`, `unitStatus_held`. The server's vocabulary
 * is closed and every member has an entry; a value this build has never heard of reads as
 * the key itself rather than as nothing, which is the catalog's own fallback.
 */
export function tk(key: string, params?: Params): string {
  return t(key as Key, params);
}

export function thk(key: string, params?: Params): string {
  return th(key as Key, params);
}
