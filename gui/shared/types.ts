// Shared TypeScript types for the host-free Peak Usage modules.

export interface PriceVector {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CatalogModel {
  id: string;
  name: string;
  canonicalId: string;
  price: PriceVector;
  multipliers: unknown[];
}

export interface Catalog {
  version: number;
  fetchedAt: number;
  models: Record<string, CatalogModel>;
}

export interface OpenRouterTimedEndpoint {
  providerName: string;
  tag: string;
  price: PriceVector | null;
  overrides: Record<string, unknown>[];
}

export interface OpenRouterFlatEndpoint {
  providerName: string;
  tag: string;
}

export interface OpenRouterEndpointModel {
  id: string;
  name: string;
  timed: OpenRouterTimedEndpoint[];
  flat: OpenRouterFlatEndpoint[];
}

export interface CachedOpenRouterEndpointModel {
  fetchedAt: number;
  id: string;
  name: string;
  timed: OpenRouterTimedEndpoint[];
  flat: OpenRouterFlatEndpoint[];
}

export interface OpenRouterEndpointCache {
  version: number;
  models: Record<string, CachedOpenRouterEndpointModel>;
}

export interface Descriptor {
  gte?: unknown;
  gt?: unknown;
  lte?: unknown;
  lt?: unknown;
  eq?: unknown;
  ne?: unknown;
  in?: unknown;
  nin?: unknown;
  not_in?: unknown;
}

export interface Multiplier {
  when: Record<string, unknown>;
  factor: number;
}

export interface PeakSegment {
  start: number;
  end: number;
  factor: number;
}

export interface Rule {
  status: "ok";
  profile: Float64Array;
  multipliers: Multiplier[];
  windows: PeakSegment[][];
  maxFactor: number;
  reason: "";
}

export interface UnsupportedRule {
  status: "unsupported";
  profile: null;
  multipliers: Multiplier[];
  windows: PeakSegment[][];
  maxFactor: 1;
  reason: string;
}

export type BuiltRule = Rule | UnsupportedRule;

export interface NextChange {
  at: number;
  fromFactor: number;
  factor: number;
  kind: "peak-start" | "peak-end" | "change";
}

export interface Evaluation {
  status: "peak" | "offpeak" | "unsupported";
  peak: boolean;
  factor: number;
  next: NextChange | null;
}

export interface OpenRouterWindow {
  days: number[] | null;
  start: number | null;
  end: number | null;
  price: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

export interface CompiledTimedEndpoint {
  providerName: string;
  tag: string;
  price: PriceVector;
  rule: BuiltRule;
}

export type CompiledOpenRouterEndpoints =
  | {
      status: "ok";
      timed: CompiledTimedEndpoint[];
      flat: { providerName: string; tag: string }[];
    }
  | { status: "unsupported"; reason: string; timed: []; flat: [] };

export interface EvaluatedTimedEndpoint extends CompiledTimedEndpoint {
  state: Evaluation;
}

export interface ResolvedModel {
  providerId: string;
  modelId: string;
  name: string;
}

export interface SourceDef {
  kind: "go" | "openrouter";
  providerId: string;
  label: string;
  storeName: string;
  timeoutSec: number;
}

export interface CacheEntry {
  data: any;
  fetchedAt: number;
  lastAttemptAt: number;
  fetching: boolean;
  inflight: Promise<boolean> | null;
  lastError: string;
  compiled: any;
  ruleCache: Map<string, any>;
}

export interface Source extends SourceDef {
  entries: Map<string, CacheEntry>;
}

export interface FetchResponse {
  ok: boolean;
  status: number;
  error?: string;
  json?: any;
  text?: string;
}

export interface FetchRequest {
  url: string;
  method: "GET";
  headers: Record<string, string>;
  timeoutSec: number;
}

export interface EngineOptions {
  now: () => number;
  fetchAsync: (request: FetchRequest) => Promise<FetchResponse>;
  readStore: (name: string) => unknown;
  writeStore: (name: string, value: unknown) => void;
  onChange?: () => void;
}

export type ModelStatus =
  | { kind: "no-model" }
  | { kind: "unsupported-provider"; model: ResolvedModel }
  | { kind: "no-catalog"; model: ResolvedModel; source: Source; cacheEntry: CacheEntry }
  | { kind: "unknown"; model: ResolvedModel; source: Source; cacheEntry: CacheEntry; cached: ModelStatus }
  | { kind: "unknown-model"; model: ResolvedModel; source: Source; cacheEntry: CacheEntry }
  | {
      kind: "flat";
      model: ResolvedModel;
      source: Source;
      cacheEntry: CacheEntry;
      modelEntry?: any;
      rule?: any;
    }
  | {
      kind: "unsupported";
      model: ResolvedModel;
      source: Source;
      cacheEntry: CacheEntry;
      rule: { reason: string };
    }
  | {
      kind: "scheduled";
      model: ResolvedModel;
      source: Source;
      cacheEntry: CacheEntry;
      modelEntry: any;
      rule: any;
      state: any;
    }
  | { kind: "openrouter"; model: ResolvedModel; source: Source; cacheEntry: CacheEntry; plan: OpenRouterPlan };

export type DetailTone = "base" | "weak" | "warning" | "success" | "danger";

export type DetailKind = "heading" | "subheading" | "value" | "text" | "weak";

export interface DetailLine {
  text: string;
  tone?: DetailTone;
  kind?: DetailKind;
}

export interface PillView {
  label: string;
  tone: "warning" | "success";
  title: string;
}

export interface ToastContent {
  title: string;
  description: string;
  variant: "error" | "default";
  tone: "error" | "warning" | "success" | "info";
}

export interface WindowDisplay {
  heading: string;
  summary: string;
  range: string;
}

export interface DisplayWindow {
  start: number;
  end: number;
  peak: boolean;
}

export interface OpenRouterPlan {
  kind: "flat" | "all-peak-same" | "all-peak-varies" | "mixed" | "soon" | "possible-soon" | "offpeak";
  timed: EvaluatedTimedEndpoint[];
  flat: OpenRouterFlatEndpoint[];
  total: number;
  timedCount: number;
  anyPeakNow: boolean;
  nextWindow: DisplayWindow | null;
  alignedNext: boolean;
  factors: number[];
  factor: number | null;
  allEndpointsPeak: boolean;
}

export type ClassifiedOpenRouterEndpoints =
  | { status: "unsupported"; reason: string }
  | ({ status: "ok" } & OpenRouterPlan);

export interface EndpointRow {
  key: string;
  stateLine: string;
  rateLine: string;
  windowsLine: string;
}
