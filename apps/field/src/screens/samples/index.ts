import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { registerBeforeRender, registerHomeSection, registerTakeover, registerWire } from "../../shell/slots.js";
import { icons } from "../../ui/icons.js";
import { renderCountForm, renderCounts, wireCounts } from "./counts.js";
import { renderDisburseForm, wireDisburseForm } from "./disburse.js";
import { renderHoldings, renderObligations, wireHoldings } from "./holdings.js";
import "./custody/index.js";
import { renderIssues } from "./custody/issues.js";
import { renderCustodyLinks } from "./custody/ledger.js";
import { t } from "./i18n.js";
import { pad } from "./pad.js";
import { renderReturnForm, wireReturnForm } from "./return.js";
import { renderTransferForm, renderTransfers, wireTransfers } from "./transfers.js";
import { renderWriteOffForm, wireWriteOffForm } from "./write-off.js";

/**
 * Sample custody: what the rep carries, what they must dispose of, transfers between reps,
 * counts, and the four forms that move stock (disburse, transfer, write off, send back).
 */

// Home order is the original page's: the deadline first, then the stock, then the two
// halves of a transfer, then counts.
registerHomeSection({ id: "obligations", order: 30, render: renderObligations });
registerHomeSection({ id: "holdings", order: 40, render: () => renderHoldings() });
registerHomeSection({ id: "transfers", order: 50, render: renderTransfers });
registerHomeSection({ id: "counts", order: 60, render: renderCounts });

registerTakeover({
  id: "disburse-form",
  order: 20,
  isOpen: () => state.disbursing !== null,
  render: () => (state.disbursing !== null ? renderDisburseForm(state.disbursing) : ""),
});
registerTakeover({
  id: "transfer-form",
  order: 30,
  isOpen: () => state.transferring !== null,
  render: () => (state.transferring !== null ? renderTransferForm(state.transferring) : ""),
});
registerTakeover({ id: "count-form", order: 40, isOpen: () => state.counting, render: renderCountForm });
registerTakeover({
  id: "write-off-form",
  order: 50,
  isOpen: () => state.writingOff !== null,
  render: () => (state.writingOff !== null ? renderWriteOffForm(state.writingOff) : ""),
});
registerTakeover({
  id: "return-form",
  order: 60,
  isOpen: () => state.returning !== null,
  render: (now) => (state.returning !== null ? renderReturnForm(state.returning, now) : ""),
});

registerBeforeRender(() => pad.snapshot());
registerWire({ id: "samples.holdings", wire: wireHoldings });
registerWire({ id: "samples.transfers", wire: wireTransfers });
registerWire({ id: "samples.counts", wire: wireCounts });
registerWire({ id: "samples.disburse", wire: wireDisburseForm });
registerWire({ id: "samples.write-off", wire: wireWriteOffForm });
registerWire({ id: "samples.return", wire: wireReturnForm });

registerRoute({
  path: "/samples",
  area: "samples",
  title: () => t("title"),
  render: (ctx) =>
    [
      renderObligations(ctx.now),
      // What the warehouse issued and the rep has not yet confirmed comes first: until it is
      // confirmed none of it is in the holdings below, and it is the one list a rep has to act
      // on before they can hand anything out.
      renderIssues(state.issues, state.outbox),
      renderHoldings(),
      renderTransfers(ctx.now),
      renderCounts(ctx.now),
      renderCustodyLinks(state.counts),
    ].join(""),
  tab: { order: 20, label: () => t("tab"), icon: icons.samples },
});
