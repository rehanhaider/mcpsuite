/** The MCP consent page, always with a query. It is server HTML, not a client route. */
const OAUTH_AUTHORIZE = /^\/oauth\/authorize\?[^#\s]+$/;

/** Keep post-login navigation inside the authenticated app or the MCP consent page. */
export function safeLoginRedirect(value: unknown): string {
  if (
    typeof value !== "string" ||
    !(/^\/app(?:\/|[?#]|$)/.test(value) || OAUTH_AUTHORIZE.test(value)) ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return "/app";
  }
  return value;
}

/** True when the client router cannot open the target, so the browser must load it. */
export function needsDocumentLoad(target: string): boolean {
  return OAUTH_AUTHORIZE.test(target);
}
