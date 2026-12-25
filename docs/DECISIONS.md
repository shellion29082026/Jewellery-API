# Decisions to approve

The build needed answers that the BRD leaves open. Rows marked **Confirmed** were settled by the owner on 25 December 2026. The rest are assumptions.

| # | Question | What the build does | Where |
|---|---|---|---|
| 1 | Product type | **Confirmed:** all types. Hallmarked gold (22K, 18K), 925 silver, certified diamonds and imitation | `rules.ts`, `rules.dart` |
| 1a | Diamonds | Set in hallmarked gold. Each piece has one certificate number tied to its hallmark ID, and is shown as natural or lab-grown. No loose diamonds | `Diamond` |
| 1b | Imitation | Fixed price, no weight or hallmark, clearly labelled, and gold, silver or diamond cannot be in the name. A shop selling only imitation needs no BIS registration | Vendor app |
| 2 | Price | Net weight x daily rate + making % + stones + GST. GST is 3% on the whole piece, **Confirmed** | `pricePiece` |
| 3 | Who sets the rate | The marketplace, each morning. One rate for all shops | Admin, Metal rates |
| 4 | Price hold | 10 minutes from checkout, with the stock | `priceLock` |
| 5 | When stock moves | Held at checkout, deducted on payment, restored on cancellation | Fixes the BRD conflict between 6.1, 6.2 and 12.2 |
| 6 | Vendor does not answer | Cancelled and refunded after 15 minutes | `vendorResponse` |
| 7 | One shop rejects | Only that shop's part is refunded. Coupons are split by value | `splitDiscount` |
| 8 | Commission | **Confirmed:** 2% of the whole bill, GST included | Admin, Commission |
| 9 | Gateway fee | Paid by the vendor | Admin, Commission |
| 10 | Tax held back | 0.1% TDS, 0.5% GST TCS | `settle` |
| 11 | PAN | Asked above Rs 2 lakh for the whole checkout | `panAbove` |
| 12 | Delivery | Insured courier, sealed box, handed over against a code. Rs 199 | `store.dart` |
| 13 | Returns | 7 days, unworn, with tag, box, bill and certificate. Refund at the price paid | Policies |
| 14 | Payout | 7 days after completion | Admin, Vendor payouts |
| 15 | Try-on at launch | Earrings, necklaces, pendants, nose pins, maang tikka. Rings and bangles need a hand photo, so later | Admin, Try-on rules |
| 16 | Try-on limits | 10 a day, photos deleted after 7 days | Admin, Try-on rules |
| 17 | Launch city | Pune | Sample |

## Decide first

**Commission.** On a Rs 10,000 plain gold piece at 12% making, the making charge is about Rs 1,040. Commission, its GST and the gateway fee come to Rs 472, or 45% of it. The owner chose the whole bill. Tell jewellers this figure when they sign up. The admin Commission page can still compare other rules.

**Tax.** GST is set at 3% on the whole piece, as the owner confirmed. Ask your CA to confirm TDS, TCS and the PAN rule before launch.

**Not in this release:** old gold exchange, buyback, gold savings schemes, ring resizing, made-to-order, vendor staff accounts, cash on delivery.
