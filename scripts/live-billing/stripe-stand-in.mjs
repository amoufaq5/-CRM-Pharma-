// A local stand-in for the part of Stripe the CRM's billing calls, over HTTP, for
// scripts/verify-billing-live.sh. The model is @crm/billing's own `FakeStripeModel` and the
// HTTP surface its `handleFakeStripe`, so the CRM's REAL `HttpStripeClient` talks to it
// through STRIPE_API_BASE_URL exactly as it would talk to Stripe.
//
// A test instrument, never a source of truth. Loopback only. `/__control/*` is how the harness
// plays the parts Stripe and the ERP play in production: the ERP creating a company's
// subscription, Stripe moving it to past_due, Stripe renewing it, Stripe signing the event it
// delivers.
//
// Usage: node stripe-stand-in.mjs <webhook-secret> [port]   → prints `stripe stand-in listening on <port>`
import { createServer } from "node:http";

import { FakeStripeModel, handleFakeStripe } from "../../packages/billing/dist/fake-stripe.js";

const secret = process.argv[2];
const port = Number(process.argv[3] ?? 0);
if (secret === undefined) throw new Error("usage: stripe-stand-in.mjs <webhook-secret> [port]");

const model = new FakeStripeModel();

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : JSON.parse(text);
}

function send(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

async function control(req, res, path) {
  const b = req.method === "POST" ? await body(req) : {};
  switch (path) {
    case "/__control/reachable":
      model.reachable = b.reachable === true;
      return send(res, 200, { reachable: model.reachable });
    case "/__control/subscribe": {
      // What the ERP's own trial or a sale does: one customer, one subscription, named lines.
      const customer = model.createCustomer({ name: b.name ?? b.tenant, email: null, metadata: { erp_tenant_id: b.tenant } });
      const s = model.createSubscription({
        customer: customer.id,
        prices: b.lookupKeys.map((k) => `price_${k}`),
        trialDays: b.trialDays ?? null,
        metadata: { erp_tenant_id: b.tenant, tenant_id: b.tenant },
        // A subscription the company has paid for a while: its period began this many days ago.
        ...(b.periodStartedDaysAgo !== undefined ? { periodStartSeconds: model.nowSeconds() - b.periodStartedDaysAgo * 86400 } : {}),
      });
      return send(res, 200, { customer: customer.id, subscription: s.id });
    }
    case "/__control/status":
      model.setStatus(b.subscription, b.status);
      return send(res, 200, model.view(b.subscription));
    case "/__control/renew":
      // Stripe renewing the subscription now: its period ends at this instant and the next begins,
      // invoiced as Stripe would (every item's full price, its own discounts applied).
      return send(res, 200, model.endPeriodNow(b.subscription));
    case "/__control/event":
      // Signed with the CRM endpoint's secret, as Stripe signs per endpoint.
      return send(res, 200, model.event(b.subscription, b.type, secret, b.createdSeconds));
    case "/__control/state":
      return send(res, 200, {
        customers: [...model.customers.values()],
        subscriptions: [...model.subscriptions.keys()].map((id) => model.view(id)),
        coupons: [...model.coupons.values()],
        invoices: [...model.invoices.values()],
        calls: model.calls,
      });
    default:
      return send(res, 404, { error: "no such control" });
  }
}

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://stand-in").pathname;
  const run = path.startsWith("/__control/") ? control(req, res, path) : handleFakeStripe(model, req, res);
  run.catch((err) => send(res, 500, { error: { message: String(err) } }));
});
server.listen(port, "127.0.0.1", () => {
  console.log(`stripe stand-in listening on ${server.address().port}`);
});
