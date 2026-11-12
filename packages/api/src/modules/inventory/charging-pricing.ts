import type { MaterialPricingBasis } from "@flowless/shared-types";
import { roundHalfUp, type OneOffPricing } from "../billing";

/*
 * How a billable item is priced to the customer (I-05), pure. Money is bigint minor units and the line is rounded
 * half up exactly once. The result is handed to Billing's one-off charge, which turns a unit price and a quantity
 * into the line amount (so quantity x unit price is rounded once there) or takes a whole-line total.
 *
 *  - sale_price: the item's own price a unit.
 *  - charge_item_price: the Tariffs charge item's amount in force a unit (Billing reads it and cites it, T-04).
 *  - cost_plus: the cost of the consumed line (frozen on the movement) plus the markup, in basis points.
 */
export interface PricingInput {
  basis: MaterialPricingBasis | null;
  salePrice: bigint | null;
  markupBp: number | null;
  /** The consumed line's cost, minor units (`stock_movement.line_value`). */
  lineValue: bigint;
}

export function materialPricing(i: PricingInput): OneOffPricing | null {
  switch (i.basis) {
    case "sale_price":
      return i.salePrice === null ? null : { kind: "unit_price", unitPrice: i.salePrice };
    case "charge_item_price":
      return { kind: "charge_item_price" };
    case "cost_plus":
      return i.markupBp === null ? null : { kind: "total", amount: roundHalfUp(i.lineValue * (10_000n + BigInt(i.markupBp)), 10_000n) };
    default:
      return null;
  }
}
