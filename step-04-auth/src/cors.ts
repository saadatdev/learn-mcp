// CORS for /mcp responses the Worker builds itself (the 401 sign-in challenge,
// the 403 refusal and the listen streams). They match the headers agents'
// handler adds to its own responses, plus WWW-Authenticate in the exposed
// list: a client running in a web page (such as the MCP Inspector) can only
// read the discovery link in a 401 if the header is exposed.

export const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "mcp-session-id, WWW-Authenticate",
  "Access-Control-Max-Age": "86400",
};

export function withMcpCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(MCP_CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
