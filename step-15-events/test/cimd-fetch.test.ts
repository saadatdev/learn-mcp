import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientMetadataFetchError, clientMetadataFetcher } from "../src/auth/cimd-fetch";

// Our fetcher for Client ID Metadata Documents. The network is replaced with
// a stub, so each case controls exactly what the "client's server" answers.

const CLIENT_ID = "https://chatgpt.com/oauth/client.json";
const OWN_HOST = "learn-mcp-step-15.example.workers.dev";
const fetchClientMetadataResource = clientMetadataFetcher({ ownHost: OWN_HOST });

function stubNetwork(response: Response) {
  const stub = vi.fn<typeof fetch>(async () => response);
  vi.stubGlobal("fetch", stub);
  return stub;
}

afterEach(() => vi.unstubAllGlobals());

describe("the CIMD fetcher", () => {
  it("returns the document and never lets fetch follow a redirect itself", async () => {
    const stub = stubNetwork(Response.json({ client_id: CLIENT_ID }));
    const response = await fetchClientMetadataResource(CLIENT_ID, { headers: { accept: "application/json" } });
    expect(response.status).toBe(200);
    expect(stub.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it.each([301, 302, 303, 307, 308])("refuses a %i redirect without following it", async (status) => {
    const stub = stubNetwork(new Response(null, { status, headers: { location: "https://attacker.example/client.json" } }));
    await expect(fetchClientMetadataResource(CLIENT_ID)).rejects.toThrow(`redirect (${status})`);
    // One request, to the client ID itself: the Location was never fetched.
    expect(stub).toHaveBeenCalledTimes(1);
    expect(String(stub.mock.calls[0]?.[0])).toBe(CLIENT_ID);
  });

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    const stub = stubNetwork(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const signal = new AbortController().signal;
    const response = await fetchClientMetadataResource(CLIENT_ID, { headers: { "if-none-match": '"v1"' }, signal });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
    // The validator and cimd()'s timeout signal reach the network untouched.
    const init = stub.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get("if-none-match")).toBe('"v1"');
    expect(init?.signal).toBe(signal);
  });

  it.each([
    "http://chatgpt.com/oauth/client.json",
    "https://localhost/client.json",
    "https://127.0.0.1/client.json",
    "https://[::1]/client.json",
    "https://user:pass@example.com/client.json",
    // 2130706433 is 127.0.0.1 written as one number; the URL parser normalises it.
    "https://2130706433/client.json",
    "https://metadata.google.internal/client.json",
    // Our own host: a client ID here would show our trusted name on the consent page.
    `https://${OWN_HOST}/api/auth/jwks`,
  ])("refuses %s before sending anything", async (url) => {
    const stub = stubNetwork(Response.json({}));
    await expect(fetchClientMetadataResource(url)).rejects.toThrow(ClientMetadataFetchError);
    expect(stub).not.toHaveBeenCalled();
  });
});
