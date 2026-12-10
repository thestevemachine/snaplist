import { boundedFetch } from "../network";

// Official versionless eBay GraphQL endpoint. Never accept a URL from a request.
export const EBAY_GRAPHQL = "https://graphqlapi.ebay.com/graphql";
export const MODERN_EBAY_SCOPES = [
  "https://api.ebay.com/oauth/api_scope/sell.listing",
  "https://api.ebay.com/oauth/api_scope/sell.offer.read",
  "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
  "https://api.ebay.com/oauth/api_scope/commerce.identity.address.readonly",
] as const;

export class ModernEbayError extends Error {
  constructor(public readonly code: string, message: string, public readonly httpStatus?: number) {
    super(message);
    this.name = "ModernEbayError";
  }
}

/** No automatic retries or fallback: an ambiguous mutation must never create a second listing. */
export async function modernEbayRequest<T>(
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  if (!token) throw new ModernEbayError("EBAY_CONNECTION_REQUIRED", "Bitte eBay verbinden.");
  let response: Response;
  try {
    response = await boundedFetch(EBAY_GRAPHQL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_DE",
        "Accept-Language": "de-DE",
      },
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    throw new ModernEbayError("MODERN_API_UNREACHABLE", "Die neue eBay-Schnittstelle ist momentan nicht erreichbar. Es erfolgt kein automatischer Wiederholungsversuch.");
  }
  if ([401, 403].includes(response.status))
    throw new ModernEbayError("MODERN_ACCESS_REQUIRED", "eBay hat den Zugriff auf die neue Schnittstelle nicht bestätigt. Bitte die neuen Berechtigungen bei eBay freigeben; bei erneutem Fehler muss die App-Freischaltung geprüft werden.", response.status);
  if (!response.ok)
    throw new ModernEbayError(response.status === 429 ? "MODERN_RATE_LIMIT" : "MODERN_HTTP_ERROR", "Die neue eBay-Schnittstelle hat die Anfrage nicht bestätigt. Bitte später erneut prüfen.", response.status);
  const text = await response.text();
  if (text.length > 2_000_000) throw new ModernEbayError("MODERN_RESPONSE_INVALID", "Die Antwort der neuen eBay-Schnittstelle ist zu groß.");
  let body: { data?: T; errors?: unknown };
  try { body = JSON.parse(text); }
  catch { throw new ModernEbayError("MODERN_RESPONSE_INVALID", "Die neue eBay-Schnittstelle hat keine gültige Antwort geliefert."); }
  // GraphQL can return HTTP 200 alongside errors and incomplete data. Never use partial data.
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      (body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length)))
    throw new ModernEbayError("MODERN_QUERY_REJECTED", "eBay hat die Anfrage an die neue Schnittstelle nicht vollständig bestätigt. Berechtigungen und API-Vertrag müssen geprüft werden.");
  if (!body.data || typeof body.data !== "object" || Array.isArray(body.data))
    throw new ModernEbayError("MODERN_RESPONSE_INVALID", "Die Antwort der neuen eBay-Schnittstelle ist unvollständig.");
  return body.data;
}

// Permission probes only: no inventory is read, ended, validated or published.
// A passing probe establishes read access, NOT complete migration or write capability.
export const MODERN_ACCESS_QUERY = `query SnaplistModernAccess {
  sellerListingSearch { __typename }
  sellerNegotiationHistory(input: {}) { __typename }
  user { __typename }
}`;
export async function checkModernEbayAccess(token: string) {
  const data = await modernEbayRequest<{
    sellerListingSearch?: { __typename?: string };
    sellerNegotiationHistory?: { __typename?: string };
    user?: { __typename?: string };
  }>(token, MODERN_ACCESS_QUERY);
  if (data.sellerListingSearch?.__typename !== "SellerListingSearchOutput" ||
      data.sellerNegotiationHistory?.__typename !== "SellerNegotiationHistorySuccess" ||
      data.user?.__typename !== "User")
    throw new ModernEbayError("MODERN_RESPONSE_INVALID", "eBay hat nicht alle benötigten Zugriffe bestätigt.");
  return { listingRead: true, offerRead: true, identityRead: true, migrationComplete: false, writesValidated: false } as const;
}
