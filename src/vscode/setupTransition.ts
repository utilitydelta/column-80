// A Set Up Models transition writes several settings (a model, autocomplete, the
// tier, then the provider), and VS Code fires one configuration event per write.
// A listener that rebuilt on each would build every intermediate pair: an Ollama
// tag on local-openai, an Anthropic service on a cleared model. While a
// transition runs, listeners defer through `afterTransition`, keyed so that any
// number of events coalesce into ONE call when the transition ends.
// Contract: session-v97 review-m1b-l2 item 3a.

let depth = 0;
const pending = new Map<string, () => void>();

export function inTransition(): boolean {
  return depth > 0;
}

/** Run `fn` as one transition. Nested calls join the outer one. */
export async function runTransition<T>(fn: () => Promise<T>): Promise<T> {
  depth += 1;
  try {
    return await fn();
  } finally {
    depth -= 1;
    if (depth === 0) {
      const due = [...pending.values()];
      pending.clear();
      for (const run of due) {
        run();
      }
    }
  }
}

/** Call `run` now, or once when the running transition ends. The last `run`
 *  registered under a key is the one called. */
export function afterTransition(key: string, run: () => void): void {
  if (depth === 0) {
    run();
    return;
  }
  pending.set(key, run);
}
