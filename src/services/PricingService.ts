import { addCost, roundCurrency, tokenTotal } from "../domain/math";
import type { CostEstimate, PricingCatalog, PricingRule, UsageCost, UsageRecord } from "../domain/types";

export class PricingService {
  private readonly metadata: ReturnType<typeof validatePricingMetadata>;
  // Rules with effectiveFrom/effectiveTo depend on the record instant, so those
  // model keys cannot use the memoized single-rule cache. They get a precomputed
  // candidate list instead, keeping the per-record cost at a couple of date
  // comparisons rather than a full catalog scan (the aggregate hot path prices
  // ~83k records per pass).
  private readonly datedCandidates = new Map<string, PricingRule[]>();
  private readonly ruleCache = new Map<string, PricingRule | undefined>();

  public constructor(private readonly catalog: PricingCatalog) {
    this.metadata = validatePricingMetadata(catalog);
    if (this.metadata.ok) {
      const datedKeys = new Set<string>();
      for (const rule of catalog.rules) {
        if (!rule.effectiveFrom && !rule.effectiveTo) {
          continue;
        }
        for (const name of [rule.model, ...rule.modelAliases]) {
          datedKeys.add(`${rule.provider}:${name.toLowerCase()}`);
        }
      }
      for (const key of datedKeys) {
        const separator = key.indexOf(":");
        const provider = key.slice(0, separator) as UsageRecord["provider"];
        const model = key.slice(separator + 1);
        this.datedCandidates.set(
          key,
          this.catalog.rules.filter(
            (rule) =>
              rule.provider === provider &&
              (rule.model.toLowerCase() === model || rule.modelAliases.some((alias) => alias.toLowerCase() === model)),
          ),
        );
      }
    }
  }

  public estimate(record: UsageRecord): CostEstimate {
    if (record.cost) {
      return { available: true, cost: record.cost };
    }

    if (!this.metadata.ok) {
      return { available: false, reason: this.metadata.reason };
    }

    if (record.pricing === "unavailable") {
      return { available: false, reason: "ambiguous_tokens" };
    }

    if (!record.model) {
      return { available: false, reason: "unknown_model" };
    }

    if (tokenTotal(record.tokens) === 0) {
      return { available: false, reason: "missing_tokens" };
    }

    const rule = this.lookupRule(record);
    if (!rule) {
      return { available: false, reason: "unknown_model" };
    }

    // Rules carry cache reads as either `cacheRead` (Claude) or `cachedInput`
    // (Codex). Source data may use the other name (pi transcripts always say
    // `cacheRead`), so map the record onto whichever category the rule prices.
    const tokens = { ...record.tokens };
    if (typeof rule.rates.cachedInput === "number" && typeof rule.rates.cacheRead !== "number" && typeof tokens.cacheRead === "number") {
      tokens.cachedInput = (tokens.cachedInput ?? 0) + tokens.cacheRead;
      delete tokens.cacheRead;
    } else if (typeof rule.rates.cacheRead === "number" && typeof rule.rates.cachedInput !== "number" && typeof tokens.cachedInput === "number") {
      tokens.cacheRead = (tokens.cacheRead ?? 0) + tokens.cachedInput;
      delete tokens.cachedInput;
    }
    const rates = rule.longContext
      ? promptTokens(tokens) > rule.longContext.appliesAboveInputTokens
        ? rule.longContext.rates
        : rule.rates
      : rule.offPeak && isOffPeak(rule.offPeak, pricingInstant(record))
        ? rule.offPeak.rates
        : rule.rates;
    const amount = Object.entries(tokens).reduce((total, [category, count]) => {
      if (typeof count !== "number") {
        return total;
      }
      // OpenAI bills a cache write in place of ordinary input, so a rule with no write rate
      // (GPT-5.5 and earlier, DeepSeek) prices it as input.
      const rate = rates[category as keyof typeof rates] ?? (category === "cacheWrite30m" ? rates.input : undefined);
      if (typeof rate !== "number") {
        return total;
      }
      return total + (count / 1_000_000) * rate;
    }, 0);

    if (amount === 0) {
      return { available: false, reason: "missing_tokens" };
    }

    return {
      available: true,
      cost: {
        amount: roundCurrency(amount),
        currency: rule.currency,
        source: "calculated",
        sourceUrl: rule.sourceUrl,
        checkedAt: rule.checkedAt,
      },
    };
  }

  private lookupRule(record: UsageRecord): PricingRule | undefined {
    if (!this.metadata.ok || !record.model) {
      return findPricingRule(this.catalog.rules, record.provider, record.model ?? "", pricingInstant(record));
    }
    const model = record.model.toLowerCase();
    const provider = pricingProviderFor(this.catalog.rules, record.provider, model);
    const key = `${provider}:${model}`;
    const datedCandidates = this.datedCandidates.get(key);
    if (datedCandidates) {
      return selectPricingRule(datedCandidates, pricingInstant(record));
    }
    if (this.ruleCache.has(key)) {
      return this.ruleCache.get(key);
    }
    const rule = findPricingRule(this.catalog.rules, provider, model);
    this.ruleCache.set(key, rule);
    return rule;
  }
}

export function estimateRecordCost(record: UsageRecord, pricing?: PricingService): UsageCost | undefined {
  if (!pricing) {
    return record.cost;
  }
  const estimate = pricing.estimate(record);
  return estimate.available ? estimate.cost : estimate.importedCost;
}

export function sumEstimatedCosts(records: UsageRecord[], pricing?: PricingService): UsageCost | undefined {
  return records.reduce<UsageCost | undefined>((total, record) => addCost(total, estimateRecordCost(record, pricing)), undefined);
}

export function findPricingRule(
  rules: PricingRule[],
  provider: UsageRecord["provider"],
  model: string,
  at?: Date,
): PricingRule | undefined {
  const normalizedModel = model.toLowerCase();
  return selectPricingRule(rulesFor(rules, pricingProviderFor(rules, provider, normalizedModel), normalizedModel), at);
}

function rulesFor(rules: PricingRule[], provider: UsageRecord["provider"], normalizedModel: string): PricingRule[] {
  return rules.filter(
    (rule) =>
      rule.provider === provider &&
      (rule.model.toLowerCase() === normalizedModel || rule.modelAliases.some((alias) => alias.toLowerCase() === normalizedModel)),
  );
}

/**
 * A source that carries another vendor's model id prices with that vendor's
 * rules unless the catalog has a rule for the source itself (imported cost
 * still wins in estimate()).
 */
function pricingProviderFor(rules: PricingRule[], provider: UsageRecord["provider"], normalizedModel: string): UsageRecord["provider"] {
  const vendor = vendorProviderFor(provider, normalizedModel);
  // lookupRule calls this per record ahead of its caches: scan the catalog only when a fallback is possible.
  return vendor === provider || rulesFor(rules, provider, normalizedModel).length > 0 ? provider : vendor;
}

/** A returned vendor must map to itself: lookupRule resolves the resolved provider again on a cache miss. */
function vendorProviderFor(provider: UsageRecord["provider"], normalizedModel: string): UsageRecord["provider"] {
  // DeepSeek bills one price list on every endpoint; its rules live under `claude`
  // because Claude Code reaches it through the Anthropic-format endpoint.
  if ((provider === "codex" || provider === "pi") && normalizedModel.startsWith("deepseek")) {
    return "claude";
  }
  if (provider !== "pi") {
    return provider;
  }
  if (normalizedModel.startsWith("claude")) {
    return "claude";
  }
  if (/^(gpt|o\d)/.test(normalizedModel)) {
    return "codex";
  }
  if (normalizedModel.startsWith("grok")) {
    return "grok";
  }
  return provider;
}

function selectPricingRule(candidates: PricingRule[], at?: Date): PricingRule | undefined {
  const applicable = candidates
    .filter((rule) => !at || pricingRuleAppliesAt(rule, at))
    .sort((a, b) => effectiveFromTime(b) - effectiveFromTime(a));

  return applicable[0] ?? candidates.find((rule) => !rule.effectiveFrom && !rule.effectiveTo);
}

export function validatePricingMetadata(catalog: PricingCatalog): { ok: true } | { ok: false; reason: "missing_pricing_metadata" } {
  if (
    !validRequiredIso(catalog.checkedAt) ||
    !Array.isArray(catalog.sourceUrls) ||
    catalog.sourceUrls.length === 0 ||
    !Array.isArray(catalog.rules) ||
    catalog.rules.length === 0
  ) {
    return { ok: false, reason: "missing_pricing_metadata" };
  }
  for (const rule of catalog.rules) {
    if (!rule.sourceUrl || !validRequiredIso(rule.checkedAt)) {
      return { ok: false, reason: "missing_pricing_metadata" };
    }
    if (!validOptionalIso(rule.effectiveFrom) || !validOptionalIso(rule.effectiveTo)) {
      return { ok: false, reason: "missing_pricing_metadata" };
    }
    if (rule.effectiveFrom && rule.effectiveTo && new Date(rule.effectiveFrom).getTime() >= new Date(rule.effectiveTo).getTime()) {
      return { ok: false, reason: "missing_pricing_metadata" };
    }
    if (!validLongContext(rule) || !validOffPeak(rule)) {
      return { ok: false, reason: "missing_pricing_metadata" };
    }
  }

  return { ok: true };
}

/** Long-context tiers count the whole prompt, cache reads and writes included. */
function promptTokens(tokens: UsageRecord["tokens"]): number {
  return (
    (tokens.input ?? 0) +
    (tokens.cachedInput ?? 0) +
    (tokens.cacheRead ?? 0) +
    (tokens.cacheWrite5m ?? 0) +
    (tokens.cacheWrite1h ?? 0) +
    (tokens.cacheWrite30m ?? 0)
  );
}

// shortcut: weekday and hour are read in UTC and public holidays are not modelled (DeepSeek bills
// Chinese public holidays off-peak; they are priced at peak here). Store an IANA zone and a holiday
// list once a provider's peak window crosses UTC midnight or holidays matter.
function isOffPeak(offPeak: NonNullable<PricingRule["offPeak"]>, at: Date | undefined): boolean {
  if (!at) {
    return false;
  }
  const day = at.getUTCDay();
  if (offPeak.peakWeekdaysOnly && (day === 0 || day === 6)) {
    return true;
  }
  const hour = at.getUTCHours();
  return !offPeak.peakHoursUtc.some(([start, end]) => hour >= start && hour < end);
}

function pricingInstant(record: UsageRecord): Date | undefined {
  // Parsers fill observedAt with the read time when a record has no timestamp; that is not when the usage happened.
  const observedAt = record.observedAt === record.source.readAt ? undefined : record.observedAt;
  for (const timestamp of [record.startedAt, observedAt, record.endedAt]) {
    if (!timestamp) {
      continue;
    }
    const time = new Date(timestamp).getTime();
    if (!Number.isNaN(time)) {
      return new Date(time);
    }
  }
  return undefined;
}

function pricingRuleAppliesAt(rule: PricingRule, at: Date): boolean {
  const atTime = at.getTime();
  const from = rule.effectiveFrom ? new Date(rule.effectiveFrom).getTime() : Number.NEGATIVE_INFINITY;
  const to = rule.effectiveTo ? new Date(rule.effectiveTo).getTime() : Number.POSITIVE_INFINITY;
  return atTime >= from && atTime < to;
}

function effectiveFromTime(rule: PricingRule): number {
  return rule.effectiveFrom ? new Date(rule.effectiveFrom).getTime() : Number.NEGATIVE_INFINITY;
}

function validRequiredIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

function validOptionalIso(value: unknown): value is string | undefined {
  return value === undefined || validRequiredIso(value);
}

function validLongContext(rule: PricingRule): boolean {
  const longContext: unknown = rule.longContext;
  if (longContext === undefined) {
    return true;
  }
  if (!isRecord(longContext)) {
    return false;
  }
  const threshold = longContext["appliesAboveInputTokens"];
  if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0) {
    return false;
  }
  return validTierRates(rule.rates, longContext["rates"]);
}

function validOffPeak(rule: PricingRule): boolean {
  const offPeak: unknown = rule.offPeak;
  if (offPeak === undefined) {
    return true;
  }
  if (!isRecord(offPeak) || rule.longContext !== undefined || typeof offPeak["peakWeekdaysOnly"] !== "boolean") {
    return false;
  }
  const hours = offPeak["peakHoursUtc"];
  if (!Array.isArray(hours) || hours.length === 0) {
    return false;
  }
  let previousEnd = -1;
  for (const range of hours as unknown[]) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)) {
      return false;
    }
    const [start, end] = range as [number, number];
    if (start <= previousEnd || start < 0 || end <= start || end > 24) {
      return false;
    }
    previousEnd = end;
  }
  const rates = offPeak["rates"];
  if (!validTierRates(rule.rates, rates)) {
    return false;
  }
  // Off-peak must not cost more than the list price; catches swapped columns.
  return Object.entries(rates as Record<string, number>).every(([key, rate]) => rate <= (rule.rates as Record<string, number>)[key]!);
}

/** A tier's rates must be non-empty finite nonnegative numbers over exactly the base rate keys. */
function validTierRates(base: unknown, rates: unknown): boolean {
  if (!isRecord(base) || !isRecord(rates)) {
    return false;
  }
  const entries = Object.entries(rates);
  if (entries.length === 0 || entries.some(([, rate]) => typeof rate !== "number" || !Number.isFinite(rate) || rate < 0)) {
    return false;
  }
  const baseKeys = Object.keys(base).sort();
  const tierKeys = Object.keys(rates).sort();
  return baseKeys.length === tierKeys.length && baseKeys.every((key, index) => key === tierKeys[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
