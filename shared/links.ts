/**
 * A web link from what someone typed or pasted. "amazon.com/dp/123" gets https:// in front, the way
 * a browser's address bar reads it. Null when it can't be a web page: words with spaces, a host
 * with no dot, or another kind of link (mailto:, javascript:).
 */
export function webLink(text: string | null | undefined): string | null {
  const typed = text?.trim();
  if (!typed) return null;
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : /^[a-z][a-z\d+.-]*:(?!\d)/i.test(typed) ? null : `https://${typed}`;
  if (!full || !URL.canParse(full)) return null;
  const url = new URL(full);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname.includes('.') || url.hostname.endsWith('.')) return null;
  return url.toString();
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4Octets(host: string): [number, number, number, number] | null {
  const m = IPV4.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

/** Link-local addresses (169.254.0.0/16, fe80::/10) such as cloud metadata services. */
function isLinkLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const ip = ipv4Octets(h);
  if (ip) return ip[0] === 169 && ip[1] === 254;
  return /^fe[89ab][0-9a-f]:/i.test(h);
}

/**
 * Whether a host is on the device itself, a home LAN, or a Tailscale tailnet — places where plain
 * http:// is normal (local Ollama, a LAN server) and safe without public TLS.
 */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || isLinkLocalHost(h)) return false;
  if (h === 'localhost' || h === '::1') return true;
  const ip = ipv4Octets(h);
  if (ip) {
    const [a, b] = ip;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    // Tailscale / CGNAT range (100.64.0.0/10).
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 unique local addresses (fc00::/7).
  if (h.includes(':')) return /^f[cd][0-9a-f]{2}:/i.test(h);
  // Single-label local names (ollama, mediaserver) and standard local suffixes.
  if (!h.includes('.')) return true;
  return /\.(local|lan|home|internal|home\.arpa)$/.test(h);
}

/**
 * Whether an address is safe to talk to as a household server or custom AI endpoint: https://
 * anywhere (except link-local), or http:// only on this machine or home network.
 */
export function isAllowedEndpointUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (!url.hostname || isLinkLocalHost(url.hostname)) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLocalHost(url.hostname);
}
