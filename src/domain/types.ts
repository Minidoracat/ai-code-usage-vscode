export const supportedProviders = ["claude", "codex", "pi", "grok"] as const;

export type UsageProvider = (typeof supportedProviders)[number];

export type UsageProviderFilter = UsageProvider | "all";

export type TokenCategory =
  | "input"
  | "output"
  | "cachedInput"
  | "cacheRead"
  | "cacheWrite5m"
  | "cacheWrite1h"
  | "cacheWrite30m"
  | "unknown";

export type TokenBreakdown = Partial<Record<TokenCategory, number>>;

export type CostSource = "calculated" | "imported";

export type UsageCost = {
  amount: number;
  currency: string;
  source: CostSource;
  sourceUrl?: string;
  checkedAt?: string;
  note?: string;
};

export type SourceKind = "json" | "jsonl" | "sqlite" | "directory" | "unknown";

export type SourceMeta = {
  sourcePath: string;
  sourceKind: SourceKind;
  schemaVersion?: string;
  parserVersion: string;
  readAt: string;
};

export type ImportIssueSeverity = "warning" | "error";

export type ImportIssue = {
  severity: ImportIssueSeverity;
  code: string;
  message: string;
  sourcePath?: string;
  line?: number;
  provider?: UsageProvider;
};

export type UsageRecord = {
  provider: UsageProvider;
  model?: string;
  sessionId?: string;
  startedAt?: string;
  endedAt?: string;
  observedAt: string;
  tokens: TokenBreakdown;
  cost?: UsageCost;
  /** Set when the source cannot be priced from its token counts (e.g. ambiguous cache accounting). */
  pricing?: "unavailable";
  source: SourceMeta;
  /** Identity of the provider response; records sharing it are copies counted once. */
  dedupeKey?: string;
  raw?: unknown;
};

export type AdapterImportResult = {
  provider: UsageProvider;
  records: UsageRecord[];
  warnings: ImportIssue[];
  errors: ImportIssue[];
  sourceMeta: SourceMeta[];
};

export type AdapterOptions = {
  usagePath?: string;
};

export interface UsageAdapter {
  readonly provider: UsageProvider;
  importUsage(options?: AdapterOptions): Promise<AdapterImportResult>;
}

export type TimeRangeKind = "today" | "yesterday" | "thisWeek" | "lastWeek" | "thisMonth" | "lastMonth" | "custom";

export type TimeZoneMode = "system" | "utc" | "custom";

export type TimeZoneState = {
  mode: TimeZoneMode;
  systemTimeZone: string;
  customTimeZone?: string;
  resolvedTimeZone: string;
  label: string;
  offsetLabel: string;
};

export type TimeRange = {
  kind: TimeRangeKind;
  startDate: string;
  endDate: string;
  start: string;
  end: string;
  timeZone: TimeZoneState;
  /** Local hour key suffix ("HH") for custom ranges with hourly boundaries. */
  startHour?: string;
  endHour?: string;
};

export type UsageSession = {
  provider: UsageProvider;
  sessionId: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  records: number;
  tokens: TokenBreakdown;
  cost?: UsageCost;
};

export type UsageSummary = {
  range: TimeRange;
  providerFilter: UsageProviderFilter;
  totals: {
    records: number;
    sessions: number;
    tokens: TokenBreakdown;
    cost?: UsageCost;
    activeModels: number;
  };
  providerSplit: Array<{
    provider: UsageProvider;
    records: number;
    sessions: number;
    tokens: TokenBreakdown;
    cost?: UsageCost;
  }>;
  modelSplit: Array<{
    provider: UsageProvider;
    model: string;
    records: number;
    tokens: TokenBreakdown;
    cost?: UsageCost;
  }>;
  trend: Array<{
    bucket: string;
    records: number;
    sessions: number;
    tokens: TokenBreakdown;
    cost?: UsageCost;
  }>;
  /** "hour" for ranges <= 48h (today/yesterday/short custom), "day" otherwise. */
  trendGranularity?: "hour" | "day";
  sessions: UsageSession[];
  warnings: ImportIssue[];
  errors: ImportIssue[];
  sourceMeta: SourceMeta[];
};

export type PricingRule = {
  provider: UsageProvider;
  model: string;
  modelAliases: string[];
  currency: string;
  priceUnit: "per_1m_tokens";
  sourceUrl: string;
  checkedAt: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  rates: Partial<Record<TokenCategory, number>>;
  longContext?: {
    appliesAboveInputTokens: number;
    rates: PricingRule["rates"];
  };
  /** Time-of-day pricing: top-level `rates` are the peak (list) price; `rates` here apply outside the peak hours. */
  offPeak?: {
    /** [start, end) whole UTC hours, ascending and non-adjacent. */
    peakHoursUtc: Array<[number, number]>;
    /** When true, Saturday and Sunday (UTC) are off-peak all day. */
    peakWeekdaysOnly: boolean;
    rates: PricingRule["rates"];
  };
};

export type PricingCatalog = {
  checkedAt: string;
  sourceUrls: string[];
  rules: PricingRule[];
};

export type CostEstimate =
  | {
      available: true;
      cost: UsageCost;
    }
  | {
      available: false;
      reason: "unknown_model" | "missing_tokens" | "missing_pricing_metadata" | "ambiguous_tokens";
      importedCost?: UsageCost;
    };
