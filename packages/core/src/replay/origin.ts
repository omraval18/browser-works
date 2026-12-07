// In-page replay sends stored (session) headers only to the exact origin the
// call was captured from. Same registrable domain is not enough.
export function sessionHeadersAllowed(targetUrl: string, capturedOrigin: string, pageOrigin: string): boolean {
  let target: URL;
  try {
    target = new URL(targetUrl, pageOrigin);
  } catch {
    return false;
  }
  return target.origin === capturedOrigin && pageOrigin === capturedOrigin;
}
