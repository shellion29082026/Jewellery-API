# Screens

All 146 IDs from the approved list, plus additions. "Connected" means the screen reads and saves through the API. Without an API address each app still runs on sample data. The admin panel was tested in a browser against the live API. The two Flutter apps have not been compiled yet, so their screens are written but unproven on a phone.

## Customer app

Code: `apps/customer/lib/screens`. Search for the ID.

| ID | Screen | State |
|---|---|---|
| CUS-001 | Splash screen | Connected |
| CUS-002 | Onboarding / introduction | Connected |
| CUS-003 | Sign in / registration method | Connected |
| CUS-004 | Mobile number entry | Connected |
| CUS-005 | OTP verification | Connected |
| CUS-006 | Email sign-in / sign-up | Connected |
| CUS-007 | Profile setup | Connected |
| CUS-008 | Forgot / recover account | Connected |
| CUS-009 | Customer home dashboard | Connected |
| CUS-010 | All categories | Connected |
| CUS-011 | Category product listing | Connected |
| CUS-012 | Subcategory listing | Connected |
| CUS-013 | Search screen | Connected |
| CUS-014 | Search results | Connected |
| CUS-015 | Filter and sort | Connected |
| CUS-016 | Nearby shops / vendors | Map view needs a maps provider; list works |
| CUS-017 | Vendor shop public profile | Connected |
| CUS-018 | Product details | Connected |
| CUS-019 | Product image gallery | Connected |
| CUS-020 | Variant and quantity selection | Connected |
| CUS-021 | Product specifications | Connected |
| CUS-022 | Product reviews and ratings | Connected |
| CUS-023 | Write a review | Connected |
| CUS-024 | Wishlist / saved products | Connected |
| CUS-025 | Recently viewed products | Connected |
| CUS-026 | Try-on introduction and consent | Connected |
| CUS-027 | Camera permission and capture | Connected, with the phone camera |
| CUS-028 | Upload photograph | Connected, with the photo library |
| CUS-029 | Photo suitability guidance / preview | Connected |
| CUS-030 | Select try-on product / variant | Connected |
| CUS-031 | AI generation progress | Connected; the server has no try-on provider yet, so the result is drawn |
| CUS-032 | Virtual try-on result | Connected; the server has no try-on provider yet, so the result is drawn |
| CUS-033 | Compare product variants / looks | Connected |
| CUS-034 | Saved try-on gallery | Connected |
| CUS-035 | Shopping cart grouped by vendor | Connected |
| CUS-036 | Coupon selection / apply coupon | Connected |
| CUS-037 | Checkout summary | Connected |
| CUS-038 | Address list | Connected |
| CUS-039 | Add / edit delivery address | Connected |
| CUS-040 | Delivery or shop pickup selection | Connected |
| CUS-041 | Select pickup shop and collection slot | Connected |
| CUS-042 | Payment method / gateway handoff | Connected to the test gateway; the real gateway page is still to add |
| CUS-043 | Payment result / order confirmation | Connected |
| CUS-044 | My orders list | Connected |
| CUS-045 | Parent order details | Connected |
| CUS-046 | Vendor sub-order details / status timeline | Connected |
| CUS-047 | Pickup code / QR display | Code shown; QR needs a package |
| CUS-048 | Delivery tracking / fulfilment status | Connected; live tracking needs the courier |
| CUS-049 | Customer profile and edit profile | Connected |
| CUS-050 | Notification centre | Connected |
| CUS-051 | Support centre / FAQ | Connected |
| CUS-052 | Create support ticket | Connected |
| CUS-053 | Support ticket conversation | Connected |
| CUS-054 | Cancellation / return / refund request | Connected, with a photo |
| CUS-055 | Refund status | Connected |
| CUS-056 | Settings, policies, privacy and logout | Connected |

## Vendor app

Code: `apps/vendor/lib/screens`. Search for the ID.

| ID | Screen | State |
|---|---|---|
| VEN-001 | Vendor splash / login | Connected |
| VEN-002 | Mobile OTP verification | Connected |
| VEN-003 | Vendor registration – owner and business details | Connected |
| VEN-004 | Shop address and map location | Map pin needs a maps provider |
| VEN-005 | Business document upload | Connected; photo or PDF |
| VEN-006 | Bank / settlement details | Explained at sign-up; details go on the gateway's page |
| VEN-007 | Terms and declarations | Connected |
| VEN-008 | Verification status / admin feedback | Connected |
| VEN-009 | Vendor dashboard | Connected |
| VEN-010 | Sales and order analytics | Connected |
| VEN-011 | Notification centre | Connected |
| VEN-012 | Shop profile | Connected |
| VEN-013 | Edit shop details and images | Details connected; the API has no shop photos yet |
| VEN-014 | Shop location and map pin | Map needs a maps provider |
| VEN-015 | Opening hours and holidays | Connected |
| VEN-016 | Delivery and pickup settings | Connected |
| VEN-017 | Pickup slots / preparation time | Connected |
| VEN-018 | Product list | Connected |
| VEN-019 | Add new product | Connected |
| VEN-020 | Edit product | Connected |
| VEN-021 | Product category and attributes | Connected |
| VEN-022 | Product image upload / gallery | Connected |
| VEN-023 | Product variants and SKU management | Connected |
| VEN-024 | Pricing and discount setup | Connected |
| VEN-025 | Product approval / rejection details | Connected |
| VEN-026 | Inventory overview | Connected |
| VEN-027 | Product / variant stock details | Connected |
| VEN-028 | Stock adjustment | Connected |
| VEN-029 | Stock movement history | Connected |
| VEN-030 | Low-stock and out-of-stock list | Connected |
| VEN-031 | New / pending orders | Connected |
| VEN-032 | Order details and accept / reject | Connected |
| VEN-033 | Preparing orders | Connected |
| VEN-034 | Ready for pickup / dispatch | Connected |
| VEN-035 | Pickup OTP / QR verification | Code entry works; QR scan needs a package |
| VEN-036 | Completed / cancelled / return orders | Connected |
| VEN-037 | Earnings, commission and settlement summary | Connected |
| VEN-038 | Order-wise earning detail | Connected |
| VEN-039 | Settlement history and statements | Payout list works; statement download later |
| VEN-040 | Vendor staff / access management (optional) | Left for the next release (optional in the BRD) |
| VEN-041 | Vendor profile, support and app settings | Connected |

## Admin panel

Code: `apps/admin/src/main.tsx lists every route`

| ID | Screen | State |
|---|---|---|
| ADM-001 | Admin login | Connected |
| ADM-002 | Password recovery | Connected |
| ADM-003 | Admin profile | Connected |
| ADM-004 | Super Admin dashboard / business overview | Connected |
| ADM-005 | Dashboard analytics and date filters | Connected |
| ADM-006 | Customer list and search | Connected |
| ADM-007 | Customer profile and activity | Connected |
| ADM-008 | Vendor list and search | Connected |
| ADM-009 | Vendor registration review queue | Connected |
| ADM-010 | Vendor verification / document review | Connected; documents open in the browser |
| ADM-011 | Vendor profile and shop details | Connected |
| ADM-012 | Vendor performance and account status | Connected |
| ADM-013 | Vendor commission override settings | Connected |
| ADM-014 | Category management | Connected |
| ADM-015 | Subcategory management | Connected |
| ADM-016 | Brand management | Connected |
| ADM-017 | Product attributes management | Connected |
| ADM-018 | Product catalogue list | Connected |
| ADM-019 | Product approval / moderation detail | Connected |
| ADM-020 | Featured products and collections | Connected |
| ADM-021 | Banner and home-page content management | Connected |
| ADM-022 | All orders dashboard | Connected |
| ADM-023 | Parent order details | Connected |
| ADM-024 | Vendor sub-order details | Connected |
| ADM-025 | Order exception / SLA monitoring | Connected |
| ADM-026 | Cancellation management | Connected |
| ADM-027 | Return and exchange management | Connected |
| ADM-028 | Refund review and processing | Connected |
| ADM-029 | Dispute and support ticket management | Connected |
| ADM-030 | Commission configuration – default 2% and overrides | Connected |
| ADM-031 | Commission ledger / order-wise breakdown | Connected |
| ADM-032 | Payment transactions | Connected; payments come from the test gateway |
| ADM-033 | Gateway settlement reconciliation | Connected; payments come from the test gateway |
| ADM-034 | Vendor payable and settlement queue | Connected |
| ADM-035 | Settlement batch / payout details | Connected |
| ADM-036 | Expense management | Connected |
| ADM-037 | Profit and loss dashboard | Connected |
| ADM-038 | Marketplace inventory overview | Connected |
| ADM-039 | Vendor / product stock detail | Connected |
| ADM-040 | Stock movement and adjustment review | Connected |
| ADM-041 | AI try-on configuration and category eligibility | Connected |
| ADM-042 | AI usage, failures and cost monitoring | Connected |
| ADM-043 | Coupons and promotions | Connected |
| ADM-044 | Notification templates and campaigns | Connected |
| ADM-045 | Reports centre and export | Connected |
| ADM-046 | Role and permission management | Connected |
| ADM-047 | Admin activity and audit logs | Connected |
| ADM-048 | Platform settings and integrations | Connected; services are set up on the server |
| ADM-049 | Policies, CMS and legal content | Connected |

## Added screens

| App | Screen | Why |
|---|---|---|
| Customer | Payments and refunds | BRD 7.6 asks for payment history |
| Customer | Bill | BRD 7.7 asks for an invoice |
| Customer | Delete photo, delete account | BRD 7.1 and 7.4 |
| Vendor | Weigh and check | Weight and hallmark ID must match the bill before handover |
| Vendor | Check a return | BRD 8.6 asks vendors to respond to returns |
| Vendor | Bank account | BRD 8.7, after onboarding |
| Vendor | Payout query | BRD 8.7 |
| Admin | Metal rates | Jewellery prices depend on a daily rate |
| Admin | Sign-in history | BRD 9.10 |
| Admin | Reviews | Neither document covered review moderation |
