/**
 * Money and order rules. All amounts are integer paise.
 * packages/market_core/lib/src/rules.dart implements the same maths, and both
 * are tested against the same figures. Change them together.
 */
export type CommissionBasis = 'after_discount' | 'before_tax' | 'making_only';

export interface MoneyConfig {
  commissionPct: number;
  basis: CommissionBasis;
  /** GST charged on the marketplace's own commission. */
  gstOnFeesPct: number;
  gatewayPct: number;
  gatewayPaidBy: 'vendor' | 'platform';
  tdsPct: number;
  tcsPct: number;
}

export const defaultMoney: MoneyConfig = {
  commissionPct: 2, basis: 'after_discount', gstOnFeesPct: 18, gatewayPct: 2,
  gatewayPaidBy: 'vendor', tdsPct: 0.1, tcsPct: 0.5,
};

export interface SettlementInput {
  goods: number;            // item total, GST included
  making?: number;          // making charges inside that total, before GST
  vendorDiscount: number;   // discount the vendor funds
  platformDiscount: number; // discount the marketplace funds; the vendor is still paid for it
  delivery: number;         // delivery fee, passed to the vendor (vendor-managed delivery)
  productGstPct: number;
}

export interface Settlement {
  customerPays: number; commissionBase: number; commission: number; commissionGst: number;
  gatewayFee: number; tds: number; tcs: number; vendorNet: number;
  /** Commission less whatever the marketplace itself absorbs. */
  platformNet: number;
}

const pct = (amount: number, rate: number) => Math.round((amount * rate) / 100);

export function settle(i: SettlementInput, c: MoneyConfig, ratePct = c.commissionPct): Settlement {
  const sale = i.goods - i.vendorDiscount;
  const customerPays = sale - i.platformDiscount + i.delivery;
  const taxable = Math.round(sale / (1 + i.productGstPct / 100));
  const commissionBase = c.basis === 'before_tax' ? taxable : c.basis === 'making_only' ? i.making ?? 0 : sale;
  const commission = pct(commissionBase, ratePct);
  const commissionGst = pct(commission, c.gstOnFeesPct);
  const fee = pct(customerPays, c.gatewayPct);
  const gatewayFee = fee + pct(fee, c.gstOnFeesPct);
  const vendorPaysGateway = c.gatewayPaidBy === 'vendor';
  const tds = pct(sale, c.tdsPct);
  const tcs = pct(taxable, c.tcsPct);
  return {
    customerPays, commissionBase, commission, commissionGst, gatewayFee, tds, tcs,
    vendorNet: sale + i.delivery - commission - commissionGst - tds - tcs - (vendorPaysGateway ? gatewayFee : 0),
    platformNet: commission - i.platformDiscount - (vendorPaysGateway ? 0 : gatewayFee),
  };
}

/** Splits an order-level discount across vendors by item value; the pieces always add up. */
export function splitDiscount(total: number, goods: number[]): number[] {
  const sum = goods.reduce((a, b) => a + b, 0);
  if (!sum) return goods.map(() => 0);
  let left = total;
  return goods.map((g, i) => {
    const part = i === goods.length - 1 ? left : Math.min(left, Math.round((total * g) / sum));
    left -= part;
    return part;
  });
}

export type SubStatus =
  | 'awaiting' | 'accepted' | 'preparing' | 'ready_pickup' | 'ready_dispatch' | 'dispatched' | 'completed'
  | 'rejected' | 'expired' | 'cancelled' | 'no_show' | 'delivery_failed' | 'return_requested' | 'returned';

export const statusLabel: Record<SubStatus, string> = {
  awaiting: 'Awaiting vendor', accepted: 'Accepted', preparing: 'Preparing', ready_pickup: 'Ready for pickup',
  ready_dispatch: 'Ready for dispatch', dispatched: 'Out for delivery', completed: 'Completed', rejected: 'Rejected',
  expired: 'Vendor timed out', cancelled: 'Cancelled', no_show: 'Not collected', delivery_failed: 'Delivery failed',
  return_requested: 'Return requested', returned: 'Returned',
};

const dead: SubStatus[] = ['rejected', 'expired', 'cancelled'];

export function parentStatus(subs: SubStatus[]): string {
  if (subs.every((s) => s === subs[0])) return statusLabel[subs[0]];
  const live = subs.filter((s) => !dead.includes(s));
  if (!live.length) return 'Cancelled';
  if (live.every((s) => s === 'completed')) return 'Partly fulfilled';
  if (live.some((s) => s === 'return_requested' || s === 'returned')) return 'Partly returned';
  return 'In progress';
}

export type RatedMetal = '22K gold' | '18K gold' | '925 silver';
/** Imitation pieces have a fixed price: no metal rate, weight or hallmark. */
export type Metal = RatedMetal | 'Imitation';
/** Paise per gram, before GST. */
export type Rates = Record<RatedMetal, number>;
export interface Diamond { carat: number; colour: string; clarity: string; cut: string; lab: string; origin: 'Natural' | 'Lab-grown' }
export interface Piece { metal: Metal; weightMg: number; makingPct: number; stones: number; fixedPrice?: number }
export interface PriceParts { fixed: number; metal: number; making: number; stones: number; gst: number; total: number }

/** Jewellery GST. CBIC treats a finished piece as one supply at 3%, making included. Confirmed by the owner, 25 Dec 2026. */
export const jewelleryGstPct = 3;
/** Above this a PAN is required (Income-tax Rules 2026, rule 159). */
export const panAbove = 2_00_000_00;

export const rateOf = (m: Metal, rates: Rates) => m === 'Imitation' ? 0 : rates[m];
export const typeOf = (p: { metal: Metal; diamond?: Diamond }) => p.metal === 'Imitation' ? 'Imitation' : p.diamond ? 'Certified diamond' : 'Gold and silver';

/** Weight x today's rate, plus making and stones, plus GST. */
export function pricePiece(p: Piece, rates: Rates): PriceParts {
  const fixed = p.metal === 'Imitation' ? p.fixedPrice ?? 0 : 0;
  const metal = Math.round((p.weightMg * rateOf(p.metal, rates)) / 1000);
  const making = pct(metal, p.makingPct);
  const before = fixed + metal + making + p.stones;
  const gst = pct(before, jewelleryGstPct);
  return { fixed, metal, making, stones: p.stones, gst, total: before + gst };
}

export const timers = { stockHoldMin: 10, vendorResponseMin: 15, pickupHoldHours: 48, settlementHoldDays: 7 };
