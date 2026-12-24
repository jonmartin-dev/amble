/** How long the server gets to answer before the app opens from its copy on the device. */
export const PAGE_WAIT_MS = 2000;

/**
 * The page to open: the server's, or the copy kept on the device when the server can't be reached,
 * answers with an error of its own (a proxy in front of a stopped server), or takes too long. A home
 * server that's out of reach often doesn't refuse, it just never answers, and everything Amble needs
 * is on the device already.
 */
export async function pageOrKept(fresh: Promise<Response>, kept: () => Promise<Response | undefined>, wait = PAGE_WAIT_MS): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), wait)));
  const answer = fresh.then(
    (res) => (res.status >= 500 ? null : res),
    () => null,
  );
  const first = await Promise.race([answer, late]);
  clearTimeout(timer);
  if (first) return first;
  // Nothing kept (it was never opened here before): whatever the server says, however long it takes.
  return (await kept()) ?? fresh;
}
