import { formatCurrency } from "../../i18n/format.js";
import { actions, button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import type { Product } from "./api.js";
import { t, th } from "./i18n.js";
import { loadProducts, visits } from "./store.js";
import { slotView } from "./view.js";

/**
 * The catalogue, read from the CRM's typed snapshot of the ERP's items — never the ERP itself.
 *
 * A reference screen: what a rep may detail, its list price, and whether the ERP still calls it
 * active. The record form and the plan's product emphasis read the same slot, so a name shown
 * here is the name shown there.
 */
export function renderProducts(now: number): string {
  const search = `<form id="product-search" role="search">
      <label>${th("searchProducts")}
        <input name="q" type="search" autocomplete="off" value="${escapeHtml(visits.productQuery)}" placeholder="${escapeHtml(t("searchPlaceholder"))}" />
      </label>
      ${actions(button({ type: "submit", label: th("search") }))}
    </form>`;
  const body = slotView(visits.products, now, (rows) => (rows.length === 0 ? emptyState(th("noProducts")) : list(rows.map(productRow))), "retry-products");
  return `${search}${section({ heading: th("productsHeading", { count: visits.products.data?.length ?? 0 }), body })}${notice("note", th("productsNote"))}`;
}

export function productRow(p: Product): string {
  const price = p.list_price !== null ? formatCurrency(p.list_price, text(p.currency, "")) : t("noPrice");
  // The price is isolated too: in Arabic the currency sign sat on the wrong side of the SKU.
  const meta = [`${p.sku !== null ? `<bdi dir="ltr">${escapeHtml(p.sku)}</bdi> · ` : ""}<bdi>${escapeHtml(price)}</bdi>`];
  const tail = [p.category, p.status !== null && p.status !== "active" ? t("productStatus", { status: productStatusWord(p.status) }) : null].filter(
    (x): x is string => x !== null && x !== "",
  );
  if (tail.length > 0) meta.push(escapeHtml(tail.join(" · ")));
  return listItem({ name: escapeHtml(text(p.name, p.erp_item_id)), meta });
}

/** The ERP's status is free text; the two words it is known to use are translated, others shown as sent. */
function productStatusWord(status: string): string {
  if (status === "inactive") return t("productInactive");
  if (status === "discontinued") return t("productDiscontinued");
  return status;
}

export function wireProducts(root: HTMLElement): void {
  root.querySelector("#product-search")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    visits.productQuery = String(new FormData(form).get("q") ?? "");
    void loadProducts();
  });
  root.querySelector("#retry-products")?.addEventListener("click", () => void loadProducts());
}
