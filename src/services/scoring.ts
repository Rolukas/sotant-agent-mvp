import { Decimal } from "decimal.js";
import type { Criteria } from "../config.ts";

export interface Offer {
  id: string;
  cost: Decimal;
  deliveryDays: number | null;
  warrantyMonths: number | null;
  creditDays: number | null;
}
export interface RankedOffer extends Offer {
  score: Decimal;
}

/**
 * Orders offers from best to worst, 0 to 100. Pass only offers approved by all three
 * departments: an excluded offer must not change the scores of the others.
 */
export function rankOffers(offers: Offer[], weights: Criteria["weights"]): RankedOffer[] {
  if (offers.length === 0) return [];
  const daysOf = (offer: Offer) =>
    offer.deliveryDays === null ? null : Math.max(offer.deliveryDays, 1);

  const lowestCost = Decimal.min(...offers.map((o) => o.cost));
  const fewestDays = Math.min(...offers.map((o) => daysOf(o) ?? Infinity));
  const mostWarranty = Math.max(...offers.map((o) => o.warrantyMonths ?? 0));
  const mostCredit = Math.max(...offers.map((o) => o.creditDays ?? 0));

  const share = (part: Decimal.Value, whole: Decimal.Value) =>
    new Decimal(whole).isZero() ? new Decimal(0) : new Decimal(part).div(whole);

  return offers
    .map((offer) => {
      const days = daysOf(offer);
      const score = share(lowestCost, offer.cost)
        .times(weights.cost)
        .plus(days === null ? 0 : share(fewestDays, days).times(weights.delivery))
        .plus(share(offer.warrantyMonths ?? 0, mostWarranty).times(weights.warranty))
        .plus(share(offer.creditDays ?? 0, mostCredit).times(weights.credit));
      return { ...offer, score: score.toDecimalPlaces(2) };
    })
    .sort(
      (a, b) =>
        b.score.comparedTo(a.score) ||
        a.cost.comparedTo(b.cost) ||
        (daysOf(a) ?? Infinity) - (daysOf(b) ?? Infinity) ||
        0,
    );
}
