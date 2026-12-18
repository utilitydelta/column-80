/**
 * What counts as THIS machine, in one place.
 *
 * A leaf on purpose: `config.ts` asks it whether an Ollama base is remote, and
 * `cloudInstruct.ts` asks it whether a `local-openai` base may be dialled at
 * all. `config.ts` imports `budgetProfile.ts`, which imports `cloudInstruct.ts`,
 * so the transport importing `config.ts` would close a cycle whose top-level
 * constants evaluate in the wrong order. `config.ts` re-exports both names.
 */

/** Loopback in every spelling that reaches this product, and nothing wider.
 *  `URL` has already normalised `127.1`, `0177.0.0.1` and `2130706433` to a
 *  dotted quad and bracketed any IPv6, so this reads the normalised form only.
 *
 *  `0.0.0.0` is here because `OLLAMA_HOST=0.0.0.0` is the standard way people
 *  expose Ollama and clients then get pointed at `http://0.0.0.0:11434`. That
 *  is this machine. Treating it as somebody else's skips the hardware probe on
 *  a purely local setup, which is the failure this predicate exists to avoid.
 *
 *  Deliberately NOT here: `ip6-localhost` and IPv4-mapped IPv6. Those are
 *  alias-resolution policy (an /etc/hosts convention in the first case), and
 *  chasing host aliases past the IP families is a different question. */
export function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]" || host === "[::]") {
    return true;
  }
  if (host === "0.0.0.0") {
    return true;
  }
  // All of 127.0.0.0/8 is loopback, not just 127.0.0.1.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * May `fnGenProvider: "local-openai"` send a prompt to this base URL?
 *
 * This is the gate that keeps the provider offline, so it is narrower than
 * `isRemoteApiBase`'s reading in every direction that could leave the machine.
 * An unparseable base, a missing scheme (`localhost:8080/v1` parses with an
 * empty hostname), a scheme other than http(s), embedded credentials
 * (`http://localhost@evil.com` is a request to evil.com), and a query or
 * fragment are all refused. The last one is not about the host: `new URL(
 * "chat/completions", base)` resolves against a base whose path ends in a query
 * by dropping the last segment, so `http://127.0.0.1:8080/v1?x=1` would post to
 * `/chat/completions` instead of `/v1/chat/completions`.
 */
export function isLocalOpenAiBase(raw: string): boolean {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "") {
    return false;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.search !== "" || url.hash !== "") {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return host !== "" && isLoopbackHost(host);
}
