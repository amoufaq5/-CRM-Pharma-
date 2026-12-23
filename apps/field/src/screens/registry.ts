/**
 * Every area of the app, one line each.
 *
 * Importing an area runs its `index.ts`, which registers its routes, home sections, banners,
 * takeovers and wires. That is the whole of wiring a new area in: add a folder under
 * `screens/`, give it an `index.ts`, and add its line here. Two people adding two areas touch
 * two different lines of this file and nothing else that is shared.
 *
 * ORDER MATTERS ONLY FOR TIES, and there are none: tabs, menu entries and home sections carry
 * an explicit `order`, so the lines below are alphabetical except `auth`, which provides the
 * signed-out screen the shell needs before anything else renders.
 */
import "./auth/index.js";
import "./accounts/index.js";
import "./admin/index.js";
import "./billing/index.js";
import "./config/index.js";
import "./content/index.js";
import "./count-approvals/index.js";
import "./device/index.js";
import "./doctors/index.js";
import "./erp/index.js";
import "./expenses/index.js";
import "./home/index.js";
import "./licences/index.js";
import "./disclosure/index.js";
import "./marketing/index.js";
import "./notifications/index.js";
import "./notify-admin/index.js";
import "./organisation/index.js";
import "./outbox/index.js";
import "./places/index.js";
import "./samples/index.js";
import "./security/index.js";
import "./settings/index.js";
import "./taxonomy/index.js";
import "./team/index.js";
import "./visits/index.js";
