import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PricingCatalog, PricingRule, UsageRecord } from "../src/domain/types";
import { findPricingRule, PricingService, validatePricingMetadata } from "../src/services/PricingService";

const inPromo = "2026-10-01T00:00:00.000Z";

test("pricing calculates known Codex model with cached input", async () => {
  const pricing = new PricingService(await catalog());
  const estimate = pricing.estimate(record("codex", "gpt-5.5", { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }));

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 35.5);
    assert.equal(estimate.cost.source, "calculated");
  }
});

test("pricing calculates known Claude model cache categories", async () => {
  const pricing = new PricingService(await catalog());
  const estimate = pricing.estimate(record("claude", "Claude Sonnet 4.6", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 }));

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 18.3);
  }
});

test("current catalog prices Claude Code snapshot model ids", async () => {
  const pricing = new PricingService(await srcCatalog());
  const haiku = pricing.estimate(record("claude", "claude-haiku-4-5-20251001", { input: 1_000_000, output: 1_000_000 }));
  const opus = pricing.estimate(record("claude", "claude-opus-4-5-20251101", { input: 1_000_000, output: 1_000_000 }));
  const sonnet = pricing.estimate(record("claude", "claude-sonnet-4-5-20250929", { input: 1_000_000, output: 1_000_000 }));

  assert.equal(haiku.available, true);
  assert.equal(opus.available, true);
  assert.equal(sonnet.available, true);
  if (haiku.available && opus.available && sonnet.available) {
    assert.equal(haiku.cost.amount, 6);
    assert.equal(opus.cost.amount, 30);
    assert.equal(sonnet.cost.amount, 18);
  }
});

test("current catalog prices Claude Opus 4.8 by id and display name", async () => {
  const pricing = new PricingService(await srcCatalog());
  const byId = pricing.estimate(record("claude", "claude-opus-4-8", { input: 1_000_000, output: 1_000_000 }));
  const byName = pricing.estimate(record("claude", "Claude Opus 4.8", { input: 1_000_000, output: 1_000_000 }));

  assert.equal(byId.available, true);
  assert.equal(byName.available, true);
  if (byId.available && byName.available) {
    assert.equal(byId.cost.amount, 30);
    assert.equal(byName.cost.amount, 30);
  }
});

test("current catalog prices Claude Opus 5 aliases and cache categories", async () => {
  const pricing = new PricingService(await srcCatalog());
  const tokens = {
    input: 1_000_000,
    output: 1_000_000,
    cacheWrite5m: 1_000_000,
    cacheWrite1h: 1_000_000,
    cacheRead: 1_000_000,
  };
  const estimates = ["claude-opus-5", "Claude Opus 5", "claude-opus-5[1m]"].map((model) =>
    pricing.estimate(record("claude", model, tokens)),
  );

  for (const estimate of estimates) {
    assert.equal(estimate.available, true);
    if (estimate.available) {
      assert.equal(estimate.cost.amount, 46.75);
    }
  }
});

test("current catalog prices Claude Fable 5 by id and display name", async () => {
  const pricing = new PricingService(await srcCatalog());
  const byId = pricing.estimate(record("claude", "claude-fable-5", { input: 1_000_000, output: 1_000_000 }));
  const byName = pricing.estimate(record("claude", "Claude Fable 5", { input: 1_000_000, output: 1_000_000 }));

  assert.equal(byId.available, true);
  assert.equal(byName.available, true);
  if (byId.available && byName.available) {
    assert.equal(byId.cost.amount, 60);
    assert.equal(byName.cost.amount, 60);
  }
});

test("current catalog prices Claude Fable 5 cache categories", async () => {
  const pricing = new PricingService(await srcCatalog());
  const estimate = pricing.estimate(record("claude", "claude-fable-5", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 }));

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 61);
  }
});

test("pricing preserves Claude cache write categories", async () => {
  const pricing = new PricingService(await catalog());
  const estimate = pricing.estimate(
    record("claude", "Claude Sonnet 4.6", { cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 }),
  );

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 9.75);
  }
});

test("current catalog prices Claude Sonnet 5 at the permanent $2 / $10 rate on both sides of 2026-09-01", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const at of ["2026-07-15T00:00:00.000Z", "2026-09-02T00:00:00.000Z"]) {
    const estimate = pricing.estimate(record("claude", "claude-sonnet-5[1m]", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 }, at));
    assert.equal(estimate.available && estimate.cost.amount, 12.2, at);
  }
});

test("current catalog prices Claude Mythos 5 by id", async () => {
  const pricing = new PricingService(await srcCatalog());
  const estimate = pricing.estimate(record("claude", "claude-mythos-5", { input: 1_000_000, output: 1_000_000 }));

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 60);
  }
});

test("current catalog prices Codex as API equivalent USD", async () => {
  const pricing = new PricingService(await srcCatalog());
  const gpt55 = pricing.estimate(record("codex", "gpt-5.5", { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }));
  const autoReview = pricing.estimate(record("codex", "codex-auto-review", { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }));

  assert.equal(gpt55.available, true);
  assert.equal(autoReview.available, true);
  if (gpt55.available && autoReview.available) {
    assert.equal(gpt55.cost.amount, 56);
    assert.equal(gpt55.cost.currency, "USD");
    assert.equal(autoReview.cost.amount, 15.925);
    assert.equal(autoReview.cost.currency, "USD");
  }
});

test("current catalog prices GPT-5.6 canonical ids and alias", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, baseAmount, longAmount] of [
    ["gpt-5.6-sol", 0.4, 38.8],
    ["gpt-5.6-terra", 0.2, 22.4],
    ["gpt-5.6-luna", 0.02, 2.24],
    ["gpt-5.6", 0.4, 38.8],
  ] as const) {
    // Inside Sol's Aug 21 – Nov 30 promotion and after Terra/Luna's Jul 30 cut.
    const base = pricing.estimate(record("codex", model, { input: 100_000 }, inPromo));
    const long = pricing.estimate(
      record("codex", model, { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }, inPromo),
    );
    assert.equal(base.available, true, model);
    assert.equal(long.available, true, model);
    if (base.available && long.available) {
      assert.equal(base.cost.amount, baseAmount, model);
      assert.equal(long.cost.amount, longAmount, model);
    }
  }
});

test("GPT-5.6 long-context pricing starts strictly above 272000 prompt tokens", async () => {
  const pricing = new PricingService(await srcCatalog());
  const below = pricing.estimate(record("codex", "gpt-5.6-sol", { input: 271_999 }, inPromo));
  const boundary = pricing.estimate(record("codex", "gpt-5.6-sol", { input: 272_000 }, inPromo));
  const above = pricing.estimate(record("codex", "gpt-5.6-sol", { input: 272_001 }, inPromo));

  assert.equal(below.available, true);
  assert.equal(boundary.available, true);
  assert.equal(above.available, true);
  if (below.available && boundary.available && above.available) {
    assert.equal(below.cost.amount, 1.087996);
    assert.equal(boundary.cost.amount, 1.088);
    assert.equal(above.cost.amount, 2.176008);
  }
});

test("GPT-5.6 tier includes cached input and applies long output rates to the whole record", async () => {
  const pricing = new PricingService(await srcCatalog());
  const cachedCrossing = pricing.estimate(
    record("codex", "gpt-5.6-sol", { input: 100_000, cachedInput: 172_001 }, inPromo),
  );
  const longOutput = pricing.estimate(record("codex", "gpt-5.6-sol", { input: 272_001, output: 1_000_000 }, inPromo));

  assert.equal(cachedCrossing.available, true);
  assert.equal(longOutput.available, true);
  if (cachedCrossing.available && longOutput.available) {
    assert.equal(cachedCrossing.cost.amount, 0.937601);
    assert.equal(longOutput.cost.amount, 32.176008);
  }
});

test("GPT-5.5 and GPT-5.4 use long-context rates", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, amount] of [
    ["gpt-5.5", 55],
    ["gpt-5.4", 27.5],
  ] as const) {
    const estimate = pricing.estimate(record("codex", model, { input: 1_000_000, output: 1_000_000 }));
    assert.equal(estimate.available, true, model);
    if (estimate.available) {
      assert.equal(estimate.cost.amount, amount, model);
    }
  }
});

test("legacy Codex pricing rules remain unchanged", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, amount] of [
    ["gpt-5.4-mini", 5.325],
    ["gpt-5.3-codex", 15.925],
  ] as const) {
    const estimate = pricing.estimate(
      record("codex", model, { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }),
    );
    assert.equal(estimate.available, true, model);
    if (estimate.available) {
      assert.equal(estimate.cost.amount, amount, model);
    }
  }
});

test("unknown model without imported cost is unavailable", async () => {
  const pricing = new PricingService(await catalog());
  const estimate = pricing.estimate(record("codex", "future-model", { input: 100 }));

  assert.equal(estimate.available, false);
  if (!estimate.available) {
    assert.equal(estimate.reason, "unknown_model");
  }
});

test("imported source cost is preserved", async () => {
  const pricing = new PricingService(await catalog());
  const estimate = pricing.estimate({
    ...record("codex", "future-model", { input: 100 }),
    cost: { amount: 0.25, currency: "USD", source: "imported" },
  });

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 0.25);
    assert.equal(estimate.cost.source, "imported");
  }
});

test("old pricing checkedAt still calculates because packaged catalogs do not expire", async () => {
  const oldCatalog = { ...(await catalog()), checkedAt: "2026-01-01T00:00:00.000Z" };
  const pricing = new PricingService(oldCatalog);
  const estimate = pricing.estimate(record("codex", "gpt-5.5", { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }));

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 35.5);
  }
});

test("pricing snapshots are selected by usage timestamp when effective dates are present", async () => {
  const baseCatalog = await catalog();
  const baseRule = baseCatalog.rules[0];
  assert.ok(baseRule);
  const snapshotCatalog: PricingCatalog = {
    ...baseCatalog,
    rules: [
      {
        ...baseRule,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveTo: "2026-05-01T00:00:00.000Z",
        rates: { input: 1, output: 2 },
      },
      {
        ...baseRule,
        effectiveFrom: "2026-05-01T00:00:00.000Z",
        rates: { input: 10, output: 20 },
      },
    ],
  };
  const pricing = new PricingService(snapshotCatalog);
  const oldEstimate = pricing.estimate(
    record("codex", "gpt-5.5", { input: 1_000_000, output: 1_000_000 }, "2026-04-30T00:00:00.000Z"),
  );
  const newEstimate = pricing.estimate(
    record("codex", "gpt-5.5", { input: 1_000_000, output: 1_000_000 }, "2026-05-02T00:00:00.000Z"),
  );

  assert.equal(oldEstimate.available, true);
  assert.equal(newEstimate.available, true);
  if (oldEstimate.available && newEstimate.available) {
    assert.equal(oldEstimate.cost.amount, 3);
    assert.equal(newEstimate.cost.amount, 30);
  }
});

test("pricing timestamp selection skips malformed startedAt and falls back to observedAt", async () => {
  const baseCatalog = await catalog();
  const baseRule = baseCatalog.rules[0];
  assert.ok(baseRule);
  const pricing = new PricingService({
    ...baseCatalog,
    rules: [
      {
        ...baseRule,
        effectiveFrom: "2026-05-01T00:00:00.000Z",
        rates: { input: 10, output: 20 },
      },
    ],
  });
  const dated = record("codex", "gpt-5.5", { input: 1_000_000, output: 1_000_000 }, "2026-05-02T00:00:00.000Z");
  const malformedStartedAt = { ...dated, startedAt: "not-a-date", source: { ...dated.source, readAt: "2026-12-01T00:00:00.000Z" } };
  const estimate = pricing.estimate(malformedStartedAt);

  assert.equal(estimate.available, true);
  if (estimate.available) {
    assert.equal(estimate.cost.amount, 30);
  }
});

test("pricing metadata rejects malformed rule periods", async () => {
  const baseCatalog = await catalog();
  const baseRule = baseCatalog.rules[0];
  assert.ok(baseRule);
  const result = validatePricingMetadata({
    ...baseCatalog,
    rules: [
      {
        ...baseRule,
        effectiveFrom: null as unknown as string,
      },
    ],
  });

  assert.deepEqual(result, { ok: false, reason: "missing_pricing_metadata" });
});

test("runtime pricing metadata validates the long-context contract", () => {
  assert.deepEqual(validatePricingMetadata(pricingCatalogWithLongContext(validLongContext())), { ok: true });

  for (const { name, longContext } of invalidLongContextCases) {
    assert.deepEqual(
      validatePricingMetadata(pricingCatalogWithLongContext(longContext)),
      { ok: false, reason: "missing_pricing_metadata" },
      name,
    );
  }
});

test("pricing CLI accepts optional catalogs and rejects the same invalid long-context matrix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-code-usage-pricing-"));
  try {
    const validPath = join(directory, "valid.json");
    await writeFile(validPath, JSON.stringify(pricingCatalogWithLongContext(validLongContext())), "utf8");
    const valid = runPricingCheck(validPath);
    assert.equal(valid.status, 0, valid.stderr);

    for (const [index, { name, longContext, diagnostic, rawNonfinite }] of invalidLongContextCases.entries()) {
      const catalogPath = join(directory, `invalid-${index}.json`);
      let contents = JSON.stringify(pricingCatalogWithLongContext(longContext));
      if (rawNonfinite) {
        contents = contents.replace('"output":null', '"output":1e400');
      }
      await writeFile(catalogPath, contents, "utf8");

      const invalid = runPricingCheck(catalogPath);
      assert.notEqual(invalid.status, 0, name);
      assert.ok(invalid.stderr.includes(diagnostic), `${name}: ${invalid.stderr}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GPT-5.6 Sol, Terra and Luna price each record by the window it falls in", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, timestamp, amount] of [
    ["gpt-5.6-sol", "2026-08-20T23:59:59.000Z", 0.5],
    ["gpt-5.6-sol", "2026-08-21T00:00:00.000Z", 0.4],
    ["gpt-5.6-sol", "2026-11-30T23:59:59.000Z", 0.4],
    ["gpt-5.6-sol", "2026-12-01T00:00:00.000Z", 0.5],
    ["gpt-5.6-terra", "2026-07-29T12:00:00.000Z", 0.25],
    ["gpt-5.6-terra", "2026-07-30T00:00:00.000Z", 0.2],
    ["gpt-5.6-luna", "2026-07-29T12:00:00.000Z", 0.1],
    ["gpt-5.6-luna", "2026-07-30T00:00:00.000Z", 0.02],
  ] as const) {
    const estimate = pricing.estimate(record("codex", model, { input: 100_000 }, timestamp));
    assert.equal(estimate.available && estimate.cost.amount, amount, `${model} ${timestamp}`);
  }
});

test("Codex cache writes use the 30-minute write rate on GPT-5.6 and later", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, timestamp, amount] of [
    ["gpt-5.6-sol", "2026-08-20T12:00:00.000Z", 0.625],
    ["gpt-5.6-sol", inPromo, 0.5],
    ["gpt-5.6-sol", "2026-12-10T00:00:00.000Z", 0.625],
    ["gpt-5.6-terra", "2026-07-29T12:00:00.000Z", 0.3125],
    ["gpt-5.6-luna", "2026-12-10T00:00:00.000Z", 0.025],
    ["gpt-6.3-astra", "2026-12-10T00:00:00.000Z", 1],
    ["gpt-6-luna", "2026-12-10T00:00:00.000Z", 0.0125],
  ] as const) {
    const estimate = pricing.estimate(record("codex", model, { cacheWrite30m: 100_000 }, timestamp));
    assert.equal(estimate.available && estimate.cost.amount, amount, `${model} ${timestamp}`);
  }
  // OpenAI's prompt-caching example: ordinary input, cached reads and 30m writes, each at its own rate.
  const mixed = pricing.estimate(record("codex", "gpt-6.1-terra", { input: 1_000, cachedInput: 4_000, cacheWrite30m: 7_000 }, inPromo));
  assert.equal(mixed.available && mixed.cost.amount, 0.00995);
});

test("Codex cache writes on rules without a write rate are priced as input", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, timestamp] of [
    ["gpt-5.5", inPromo],
    ["gpt-5.4-mini", inPromo],
    // DeepSeek bills writes as cache-miss input, peak and off-peak alike.
    ["deepseek-v4-pro", "2026-12-15T02:00:00.000Z"],
    ["deepseek-v4-pro", "2026-12-15T05:00:00.000Z"],
  ] as const) {
    const write = pricing.estimate(record("codex", model, { cacheWrite30m: 100_000 }, timestamp));
    const input = pricing.estimate(record("codex", model, { input: 100_000 }, timestamp));
    assert.equal(input.available, true, `${model} ${timestamp}`);
    assert.deepEqual(write, input, `${model} ${timestamp}`);
  }
});

test("Codex cache writes count toward the long-context threshold", async () => {
  const pricing = new PricingService(await srcCatalog());
  const boundary = pricing.estimate(record("codex", "gpt-5.6-sol", { input: 100_000, cacheWrite30m: 172_000 }, inPromo));
  const above = pricing.estimate(record("codex", "gpt-5.6-sol", { input: 100_000, cacheWrite30m: 172_001 }, inPromo));
  // The input-rate fallback follows the tier too.
  const fallbackLong = pricing.estimate(record("codex", "gpt-5.5", { input: 200_000, cacheWrite30m: 100_000 }, inPromo));

  assert.equal(boundary.available && boundary.cost.amount, 1.26);
  assert.equal(above.available && above.cost.amount, 2.52001);
  assert.equal(fallbackLong.available && fallbackLong.cost.amount, 3);
});

test("DeepSeek prices each record at the peak or off-peak rate of its window", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [model, timestamp, amount] of [
    ["deepseek-flash", "2026-08-03T02:00:00.000Z", 0.14], // before peak/off-peak pricing
    ["deepseek-flash", "2026-08-22T02:00:00.000Z", 0.44], // Saturday, but the August window has peak hours every day
    ["deepseek-flash", "2026-08-23T07:00:00.000Z", 0.44], // Sunday, second peak range, August window
    ["deepseek-flash", "2026-08-24T05:00:00.000Z", 0.22], // Monday, between the two peak ranges
    ["deepseek-flash", "2026-09-14T01:00:00.000Z", 0.3], // Monday, peak range start is inclusive
    ["deepseek-flash", "2026-09-14T04:00:00.000Z", 0.15], // Monday, peak range end is exclusive
    ["deepseek-flash", "2026-09-14T09:00:00.000Z", 0.3], // Monday, second peak range
    ["deepseek-flash", "2026-09-14T10:00:00.000Z", 0.15], // Monday, second peak range end is exclusive
    ["deepseek-flash", "2026-09-12T02:00:00.000Z", 0.15], // Saturday, weekdays-only peak from Sep 10
    ["deepseek-flash", "2026-09-13T02:00:00.000Z", 0.15], // Sunday, weekdays-only peak from Sep 10
    // Pro keeps its August price after Sep 10 (pricing page), not the Flash price news260910 mentions.
    ["deepseek-v4-pro", "2026-12-15T02:00:00.000Z", 1.32],
    ["deepseek-v4-pro", "2026-12-19T02:00:00.000Z", 0.66],
    ["deepseek-v4-flash", "2026-09-14T01:00:00.000Z", 0.3], // legacy name DeepSeek still accepts
  ] as const) {
    // One set of rules under `claude` prices DeepSeek for Claude Code, Codex and pi (#20).
    for (const provider of ["claude", "codex", "pi"] as const) {
      const estimate = pricing.estimate(record(provider, model, { input: 1_000_000 }, timestamp));
      assert.equal(estimate.available && estimate.cost.amount, amount, `${provider} ${model} ${timestamp}`);
    }
  }
  const undated = { ...record("claude", "deepseek-v4-flash", { input: 1_000_000 }, "not-a-date"), observedAt: "not-a-date" };
  const fallback = pricing.estimate(undated);
  assert.equal(fallback.available && fallback.cost.amount, 0.3, "no usable timestamp: latest window at peak");
  // What the JSON parsers emit for a record without a timestamp: observedAt is the read time (a Saturday here).
  const readTimeOnly = { ...record("claude", "deepseek-v4-flash", { input: 1_000_000 }, "2026-12-19T02:00:00.000Z"), startedAt: undefined };
  const readTime = pricing.estimate(readTimeOnly);
  assert.equal(readTime.available && readTime.cost.amount, 0.3, "read time is not a usage time: peak");
});

test("DeepSeek prices cache hits once whether the source reports cachedInput or cacheRead", async () => {
  const pricing = new PricingService(await srcCatalog());
  const tuesdayPeak = "2026-12-15T02:00:00.000Z";
  const tuesdayOffPeak = "2026-12-15T05:00:00.000Z";
  // Codex subtracts cached tokens from input; pi reports them as cacheRead.
  const codexPeak = pricing.estimate(record("codex", "deepseek-flash", { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }, tuesdayPeak));
  const codexOffPeak = pricing.estimate(record("codex", "deepseek-flash", { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 }, tuesdayOffPeak));
  const pi = pricing.estimate(record("pi", "deepseek-flash", { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 }, tuesdayPeak));

  assert.equal(codexPeak.available && codexPeak.cost.amount, 1.506); // 0.3 + 0.006 + 1.2
  assert.equal(codexOffPeak.available && codexOffPeak.cost.amount, 0.753);
  assert.equal(pi.available && pi.cost.amount, 1.506);
});

test("a source's own rule beats the shared DeepSeek rules, and only DeepSeek borrows across Codex", async () => {
  const base = await srcCatalog();
  const sol = base.rules.find((rule) => rule.model === "gpt-5.5")!;
  const withCodexDeepSeek: PricingCatalog = {
    ...base,
    rules: [...base.rules, { ...sol, model: "deepseek-flash", modelAliases: [], rates: { input: 9, output: 9 }, longContext: undefined }],
  };
  const at = "2026-12-15T02:00:00.000Z";
  const own = new PricingService(withCodexDeepSeek);
  const codexOwn = own.estimate(record("codex", "deepseek-flash", { input: 1_000_000 }, at));
  const piShared = own.estimate(record("pi", "deepseek-flash", { input: 1_000_000 }, at));
  assert.equal(codexOwn.available && codexOwn.cost.amount, 9);
  assert.equal(piShared.available && piShared.cost.amount, 0.3);

  const shared = new PricingService(base);
  assert.equal(shared.estimate(record("codex", "claude-opus-5", { input: 1_000_000 })).available, false);
  // Model cards look rules up through findPricingRule, not PricingService.
  assert.equal(findPricingRule(base.rules, "codex", "deepseek-flash", new Date(at))?.rates.input, 0.3);
});

test("Claude Haiku 5.5 tiers on the whole prompt, cache reads and writes included", async () => {
  const pricing = new PricingService(await srcCatalog());
  const base = pricing.estimate(record("claude", "claude-haiku-5-5", { input: 50_000, cacheRead: 50_000 }));
  const long = pricing.estimate(record("claude", "claude-haiku-5-5", { input: 50_000, cacheRead: 50_000, cacheWrite1h: 1 }));

  assert.equal(base.available && base.cost.amount, 0.0055); // 50K*0.10 + 50K*0.01
  assert.equal(long.available && long.cost.amount, 0.027501); // 50K*0.50 + 50K*0.05 + 1*1
});

test("current catalog prices the December 2026 model additions", async () => {
  const pricing = new PricingService(await srcCatalog());
  for (const [provider, model, tokens, amount] of [
    ["claude", "claude-opus-5-6", { input: 1_000_000, cacheRead: 1_000_000 }, 4.2],
    ["claude", "claude-sonnet-5-6[1m]", { output: 1_000_000, cacheRead: 1_000_000 }, 10.1],
    ["claude", "claude-opus-5-5", { input: 1_000_000, cacheRead: 1_000_000 }, 4.2],
    ["claude", "claude-fable-5.2[1m]", { output: 1_000_000 }, 40],
    ["claude", "claude-sonnet-5-5", { cacheRead: 1_000_000 }, 0.1],
    ["codex", "gpt-6.3-astra", { input: 100_000 }, 0.8],
    ["codex", "gpt-6.2-sol", { input: 100_000, cachedInput: 100_000 }, 0.21],
    ["pi", "gpt-6-luna", { output: 1_000_000 }, 0.5],
    ["grok", "grok-4.7", { input: 100_000 }, 0.2],
  ] as const) {
    const estimate = pricing.estimate(record(provider, model, tokens));
    assert.equal(estimate.available && estimate.cost.amount, amount, model);
  }
});

function validOffPeak(): PricingRule["offPeak"] {
  return { peakHoursUtc: [[1, 4], [6, 10]], peakWeekdaysOnly: true, rates: { input: 2.5, cachedInput: 0.25, output: 15 } };
}

const invalidOffPeakCases: Array<{ name: string; offPeak: unknown; longContext?: unknown; rates?: unknown; diagnostic: string }> = [
  { name: "no peak hours", offPeak: { ...validOffPeak(), peakHoursUtc: [] }, diagnostic: "offPeak.peakHoursUtc" },
  { name: "adjacent ranges", offPeak: { ...validOffPeak(), peakHoursUtc: [[1, 4], [4, 10]] }, diagnostic: "offPeak.peakHoursUtc" },
  { name: "descending ranges", offPeak: { ...validOffPeak(), peakHoursUtc: [[6, 10], [1, 4]] }, diagnostic: "offPeak.peakHoursUtc" },
  { name: "past midnight", offPeak: { ...validOffPeak(), peakHoursUtc: [[20, 25]] }, diagnostic: "offPeak.peakHoursUtc" },
  { name: "fractional hour", offPeak: { ...validOffPeak(), peakHoursUtc: [[1.5, 4]] }, diagnostic: "offPeak.peakHoursUtc" },
  { name: "weekday flag missing", offPeak: { ...validOffPeak(), peakWeekdaysOnly: "yes" }, diagnostic: "offPeak.peakWeekdaysOnly" },
  {
    name: "rate keys differ",
    offPeak: { ...validOffPeak(), rates: { input: 2.5, output: 15 } },
    diagnostic: "offPeak.rates keys must match base rates",
  },
  {
    name: "off-peak above peak",
    offPeak: { ...validOffPeak(), rates: { input: 6, cachedInput: 0.25, output: 15 } },
    diagnostic: "offPeak.rates.input must not exceed the peak rate",
  },
  {
    name: "non-numeric peak rate",
    offPeak: validOffPeak(),
    rates: { input: "oops", cachedInput: 0.5, output: 30 },
    diagnostic: "offPeak.rates.input must not exceed the peak rate",
  },
  {
    name: "combined with long context",
    offPeak: validOffPeak(),
    longContext: { appliesAboveInputTokens: 272_000, rates: { input: 10, cachedInput: 1, output: 45 } },
    diagnostic: "offPeak cannot be combined with longContext",
  },
];

function pricingCatalogWithOffPeak(offPeak: unknown, longContext?: unknown, rates?: unknown): PricingCatalog {
  const catalog = pricingCatalogWithLongContext(longContext);
  const rule = catalog.rules[0]!;
  catalog.rules[0] = { ...rule, rates: (rates ?? rule.rates) as PricingRule["rates"], offPeak: offPeak as PricingRule["offPeak"] };
  return catalog;
}

test("pricing CLI reports alias conflicts and missing aliases as diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ai-code-usage-aliases-"));
  try {
    const conflict = pricingCatalogWithLongContext(undefined);
    conflict.rules.push({ ...conflict.rules[0]!, model: "gpt-other", modelAliases: ["GPT-Test"] });
    const missing = pricingCatalogWithLongContext(undefined);
    delete (missing.rules[0] as Partial<PricingRule>).modelAliases;
    // Two dated windows: the window check also reads modelAliases.
    const notArray = pricingCatalogWithLongContext(undefined);
    const first = { ...notArray.rules[0]!, modelAliases: { gpt: true } as unknown as string[] };
    notArray.rules = [
      { ...first, effectiveTo: "2026-09-01T00:00:00.000Z" },
      { ...first, effectiveFrom: "2026-09-01T00:00:00.000Z" },
    ];
    for (const [name, catalog, diagnostic] of [
      ["alias conflict", conflict, "codex:gpt-test is claimed by both gpt-test and gpt-other"],
      ["missing aliases", missing, "missing modelAliases"],
      ["aliases not an array", notArray, "modelAliases must be an array of strings"],
    ] as const) {
      const catalogPath = join(directory, `${name.replace(" ", "-")}.json`);
      await writeFile(catalogPath, JSON.stringify(catalog), "utf8");
      const result = runPricingCheck(catalogPath);
      assert.notEqual(result.status, 0, name);
      assert.ok(result.stderr.includes(diagnostic) && !result.stderr.includes("TypeError"), `${name}: ${result.stderr}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("runtime and CLI pricing checks accept a valid off-peak tier and reject the same invalid matrix", async () => {
  assert.deepEqual(validatePricingMetadata(pricingCatalogWithOffPeak(validOffPeak())), { ok: true });
  const directory = await mkdtemp(join(tmpdir(), "ai-code-usage-offpeak-"));
  try {
    const validPath = join(directory, "valid.json");
    await writeFile(validPath, JSON.stringify(pricingCatalogWithOffPeak(validOffPeak())), "utf8");
    const valid = runPricingCheck(validPath);
    assert.equal(valid.status, 0, valid.stderr);

    for (const [index, { name, offPeak, longContext, rates, diagnostic }] of invalidOffPeakCases.entries()) {
      const catalog = pricingCatalogWithOffPeak(offPeak, longContext, rates);
      assert.deepEqual(validatePricingMetadata(catalog), { ok: false, reason: "missing_pricing_metadata" }, name);
      const catalogPath = join(directory, `invalid-${index}.json`);
      await writeFile(catalogPath, JSON.stringify(catalog), "utf8");
      const invalid = runPricingCheck(catalogPath);
      assert.notEqual(invalid.status, 0, name);
      assert.ok(invalid.stderr.includes(diagnostic), `${name}: ${invalid.stderr}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function catalog(): Promise<PricingCatalog> {
  return JSON.parse(await readFile("test/fixtures/pricing/catalog.json", "utf8")) as PricingCatalog;
}

async function srcCatalog(): Promise<PricingCatalog> {
  return JSON.parse(await readFile("src/pricing/catalog.json", "utf8")) as PricingCatalog;
}

function record(
  provider: UsageRecord["provider"],
  model: string,
  tokens: UsageRecord["tokens"],
  timestamp = "2026-04-30T00:00:00.000Z",
): UsageRecord {
  return {
    provider,
    model,
    sessionId: "pricing-test",
    startedAt: timestamp,
    observedAt: timestamp,
    tokens,
    source: {
      sourcePath: "pricing-test",
      sourceKind: "json",
      parserVersion: "test",
      readAt: timestamp,
    },
  };
}

function validLongContext(): PricingRule["longContext"] {
  return {
    appliesAboveInputTokens: 272_000,
    rates: { input: 10, cachedInput: 1, output: 45 },
  };
}

const invalidLongContextCases: Array<{
  name: string;
  longContext: unknown;
  diagnostic: string;
  rawNonfinite?: boolean;
}> = [
  { name: "zero threshold", longContext: { ...validLongContext(), appliesAboveInputTokens: 0 }, diagnostic: "longContext.appliesAboveInputTokens" },
  { name: "negative threshold", longContext: { ...validLongContext(), appliesAboveInputTokens: -1 }, diagnostic: "longContext.appliesAboveInputTokens" },
  { name: "fractional threshold", longContext: { ...validLongContext(), appliesAboveInputTokens: 1.5 }, diagnostic: "longContext.appliesAboveInputTokens" },
  {
    name: "unsafe threshold",
    longContext: { ...validLongContext(), appliesAboveInputTokens: Number.MAX_SAFE_INTEGER + 1 },
    diagnostic: "longContext.appliesAboveInputTokens",
  },
  { name: "empty rates", longContext: { appliesAboveInputTokens: 272_000, rates: {} }, diagnostic: "longContext.rates must be a non-empty object" },
  {
    name: "missing rate key",
    longContext: { appliesAboveInputTokens: 272_000, rates: { input: 10, cachedInput: 1 } },
    diagnostic: "longContext.rates keys must match base rates",
  },
  {
    name: "extra rate key",
    longContext: { appliesAboveInputTokens: 272_000, rates: { input: 10, cachedInput: 1, output: 45, cacheRead: 0 } },
    diagnostic: "longContext.rates keys must match base rates",
  },
  {
    name: "negative rate",
    longContext: { appliesAboveInputTokens: 272_000, rates: { input: 10, cachedInput: 1, output: -1 } },
    diagnostic: "longContext.rates values must be finite nonnegative numbers",
  },
  {
    name: "non-number rate",
    longContext: { appliesAboveInputTokens: 272_000, rates: { input: 10, cachedInput: 1, output: "45" } },
    diagnostic: "longContext.rates values must be finite nonnegative numbers",
  },
  {
    name: "nonfinite rate",
    longContext: { appliesAboveInputTokens: 272_000, rates: { input: 10, cachedInput: 1, output: Number.POSITIVE_INFINITY } },
    diagnostic: "longContext.rates values must be finite nonnegative numbers",
    rawNonfinite: true,
  },
];

function pricingCatalogWithLongContext(longContext: unknown): PricingCatalog {
  return {
    checkedAt: "2026-07-10T00:00:00.000Z",
    sourceUrls: ["https://developers.openai.com/api/docs/pricing"],
    rules: [
      {
        provider: "codex",
        model: "gpt-test",
        modelAliases: [],
        currency: "USD",
        priceUnit: "per_1m_tokens",
        sourceUrl: "https://developers.openai.com/api/docs/pricing",
        checkedAt: "2026-07-10T00:00:00.000Z",
        rates: { input: 5, cachedInput: 0.5, output: 30 },
        longContext: longContext as PricingRule["longContext"],
      },
    ],
  };
}

function runPricingCheck(catalogPath: string) {
  return spawnSync(process.execPath, ["scripts/check-pricing.mjs", catalogPath], { encoding: "utf8" });
}

test("pi records without a pi-specific rule price with the model's native vendor rule", async () => {
  const pricing = new PricingService(await srcCatalog());
  const claude = pricing.estimate(record("pi", "claude-opus-5", { input: 1_000_000 }));
  const codex = pricing.estimate(record("pi", "gpt-6-astra", { input: 100_000 }));
  const unknown = pricing.estimate(record("pi", "some-unknown-model", { input: 1_000_000 }));

  assert.equal(claude.available && claude.cost.amount, 5);
  assert.equal(codex.available && codex.cost.amount, 1);
  assert.equal(unknown.available, false);

  // pi transcripts report cache reads as `cacheRead`; a Codex rule prices them as
  // `cachedInput` and counts them toward the long-context threshold.
  const cached = pricing.estimate(record("pi", "gpt-5.6-sol", { input: 100_000, cacheRead: 200_000 }, inPromo));
  assert.equal(cached.available && cached.cost.amount, 0.96); // 300K > 272K: 100K*8 + 200K*0.8
});

test("current catalog prices GPT-6 Astra and Claude Fable/Mythos 5.1", async () => {
  const pricing = new PricingService(await srcCatalog());
  const astra = pricing.estimate(record("codex", "gpt-6-astra", { input: 100_000, output: 100_000 }));
  const fable = pricing.estimate(record("claude", "claude-fable-5-1", { cacheRead: 1_000_000 }));
  const mythos = pricing.estimate(record("claude", "claude-mythos-5.1[1m]", { input: 1_000_000 }));

  assert.equal(astra.available && astra.cost.amount, 6);
  assert.equal(fable.available && fable.cost.amount, 0.25);
  assert.equal(mythos.available && mythos.cost.amount, 10);
});

test("pi fallback honours dated vendor rules per record, regardless of import order", async () => {
  const base = await srcCatalog();
  const sol = base.rules.find((rule) => rule.model === "gpt-5.5")!;
  const dated: PricingCatalog = {
    ...base,
    rules: [
      { ...sol, model: "gpt-dated", modelAliases: [], effectiveTo: "2026-09-01T00:00:00.000Z", rates: { input: 1, output: 1 }, longContext: undefined },
      { ...sol, model: "gpt-dated", modelAliases: [], effectiveFrom: "2026-09-01T00:00:00.000Z", rates: { input: 2, output: 2 }, longContext: undefined },
    ],
  };
  const before = record("pi", "gpt-dated", { input: 1_000_000 }, "2026-08-15T00:00:00.000Z");
  const after = record("pi", "gpt-dated", { input: 1_000_000 }, "2026-09-15T00:00:00.000Z");
  const expected = new Map([[before, 1], [after, 2]]);
  for (const order of [[before, after], [after, before]]) {
    const pricing = new PricingService(dated);
    for (const item of order) {
      const estimate = pricing.estimate(item);
      assert.equal(estimate.available && estimate.cost.amount, expected.get(item), item.startedAt);
    }
  }
});

test("current catalog prices xAI Grok models with the 200K long-context threshold", async () => {
  const pricing = new PricingService(await srcCatalog());
  const short = pricing.estimate(record("pi", "grok-4.6", { input: 100_000, cacheRead: 99_999, output: 1_000 }));
  const long = pricing.estimate(record("pi", "grok-4.6", { input: 100_000, cacheRead: 100_000, output: 1_000 }));
  const alias = pricing.estimate(record("pi", "grok-4.20", { input: 1_000_000 }));

  // 100K*2 + 99,999*0.5 + 1K*6 ; cacheRead is priced as cachedInput and counts toward the prompt.
  assert.equal(short.available && short.cost.amount, 0.256);
  assert.equal(long.available && long.cost.amount, 0.512);
  assert.equal(alias.available && alias.cost.amount, 2.5);
});
