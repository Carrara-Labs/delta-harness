// Shared by the judge tests: a provider around a fake client, priced like the TypeSafe lane.
import type { JudgeClient, JudgeProvider } from "../src/judge-providers";

export function fakeProvider(
  client: JudgeClient,
  pricePerMtok = 0.042,
  model = "m",
): JudgeProvider {
  return {
    kind: "typesafe",
    model,
    estimateUsd: (chars) => (chars / 3) * (pricePerMtok / 1e6),
    client: async (b, s) => {
      const r = await client(b, s);
      return r.ok ? { ...r, model, costUsd: (r.inputTokens * pricePerMtok) / 1e6 } : r;
    },
  };
}
