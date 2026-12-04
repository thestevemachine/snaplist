# eBay modernization: access preparation, not a completed cutover

Status (2026-12-01): the existing production listing and relister transports remain Trading XML. This change adds opt-in OAuth consent and an on-demand GraphQL read-access probe. It does NOT claim to migrate listing workflows or prove write permission. Do not mark the migration complete based on a successful probe.

## Implemented

- Fixed HTTPS GraphQL endpoint, Bearer OAuth, German marketplace, bounded requests, no redirects, no raw upstream errors or tokens returned to the browser.
- GraphQL partial errors fail closed even with HTTP 200. No automatic mutation retries or fallback to another transport.
- Explicit new consent requests `sell.listing`, `sell.offer.read`, and identity read/address scopes alongside existing permissions. Normal connection requests retain their original scope list.
- Refresh requests omit the optional `scope` parameter, preserving exactly the original consent's permissions for both old and newly authorized accounts.
- Authenticated `POST /api/ebay/modern-readiness` probes listing, offers and identity read access. No background probes or periodic polling.
- Existing CSRF/account-bound OAuth nonce and current-account encrypted token storage remain authoritative. No shared token row is modified.

## Still required before cutover

1. Verify the app keyset is assigned the new scopes and authorize the same seller through the eBay consent screen. Shared-connection owners need the personal callback/RuName configured before using the per-account consent flow.
2. Obtain and pin the official schema. On 2026-12-01 a direct request to `https://developer.ebay.com/develop/api/spec/listing.graphqls` returned HTTP 404; indexed documentation contained a schema. Resolve this discrepancy before relying on its contract for live mutations.
3. Implement and contract-test the complete input/output mappings below, including current regulatory data, shipping/payment/return policies, both categories, quantity/sales status, offer risk checks, publication identity, and ambiguous-create recovery. Do not drop fields that cannot be represented.
4. Test validation-only, create/end/recovery and read-back behavior in Sandbox with separate Sandbox credentials. No test may end a real seller listing merely to validate the migration.
5. Deploy the tested adapter, verify an authorized controlled listing flow, then enable it. Keep persisted job phases and idempotency keys stable across the change. Never blindly replay a create request through a different API after an uncertain result.

## Current dependencies and intended replacements

| Current call | Modern replacement |
| --- | --- |
| GetUser | User GraphQL / Identity REST, with seller/address scopes |
| GetItem | sellerListings (one listing ID per request) |
| GetMyeBaySelling | sellerListingSearch, cursor pagination and START_TIME sort; retain 25-item manual window |
| GetBestOffers | sellerNegotiationHistory; verify complete item-bound active-offer coverage |
| VerifyAddFixedPriceItem | createListing with VALIDATE options, without publication |
| AddFixedPriceItem | createListing, same stable 32-character uppercase hex idempotency key |
| EndFixedPriceItem | endListing, with confirmed listing identity and end reason |

Media, Taxonomy, Account and existing Inventory REST calls must be checked separately against the official migration/deprecation tables. Inventory-managed listings must continue to use Inventory API, not the GraphQL Listing adapter.

## Primary references

- https://developer.ebay.com/develop/guides/sell/modern-apis-migration-guide
- https://developer.ebay.com/develop/guides/sell/using-ebay-graphql-apis
- https://developer.ebay.com/develop/api/spec/listing.graphqls
- https://developer.ebay.com/develop/guides/sell/authorization
