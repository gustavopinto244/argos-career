#!/usr/bin/env node
/**
 * Each pipeline stage invocable independently, the actual test of principle 2
 * (docs/02-architecture.md) for this milestone: `dedup` re-scans the corpus
 * for near-duplicates without touching a collector or the network at all.
 *
 *   argos collect [--job-name <text>] [--city <text>] [--max-results <n>]
 *                 [--since-days <n>]  # one-off wider window, e.g. after
 *                                     # adding a query term (ADR-019)
 *   argos dedup [--similarity-threshold <0-1>] [--window-days <n>] [--reset]
 *   argos deliver
 *   argos studyplan
 *   argos discard <fingerprint> [--reason <text>]
 */
import { parseArgs } from "node:util";
import { CollectorPort } from "../posting/domain/ports/collector.port";
import { Posting } from "../posting/domain/posting";
import { collectorFor } from "../posting/infrastructure/collector-registry";
import {
  Normalizer,
  normalizerFor,
} from "../posting/infrastructure/normalizer-registry";
import {
  DEFAULT_DEDUP_CONFIG,
  DedupConfig,
  dedupSimilarPostings,
  DedupOutcome as DedupSimilarPostingsOutcome,
  ShadowDuplicateCandidate,
} from "../persistence/application/dedup-similar-postings";
import {
  createDatabase,
  Db,
  runMigrations,
} from "../persistence/infrastructure/db";
import { PostingsRepository } from "../persistence/infrastructure/postings-repository";
import {
  RunCounts,
  RunsRepository,
  parseFailedSources,
  parseTruncatedSources,
} from "../persistence/infrastructure/runs-repository";
import { PostingEventsRepository } from "../persistence/infrastructure/posting-events-repository";
import { DeliveryOperationsRepository } from "../persistence/infrastructure/delivery-operations-repository";
import { applyPreFilter } from "../prefilter/domain/pre-filter";
import { Criteria } from "../prefilter/domain/criteria";
import { loadCriteria } from "../prefilter/infrastructure/criteria-loader";
import { hashCriteria } from "../prefilter/domain/criteria-hash";
import { partitionByOrigin } from "../prefilter/domain/posting-origin";
import { rankForScoring } from "../prefilter/domain/rank-for-scoring";
import { classifyTrack } from "../prefilter/domain/classify-track";
import { Profile } from "../profile/domain/profile";
import { loadProfile } from "../profile/infrastructure/profile-loader";
import { deriveProfileKeywords } from "../profile/domain/profile-keywords";
import { hashProfile } from "../profile/domain/profile-hash";
import { ScorerPort } from "../scoring/domain/ports/scorer.port";
import { EMPTY_RECOMMENDATION } from "../scoring/domain/recommendation";
import { scoreFailureOutcome, Verdict } from "../scoring/domain/types";
import { buildScorer } from "../scoring/infrastructure/build-scorer";
import { resolveScoringTracks } from "../scoring/infrastructure/api-scorer";
import { computeScore } from "../scoring/domain/score";
import { buildScoringConfig } from "../scoring/infrastructure/scoring-config";
import {
  STAGE_A_PROMPT_VERSION,
  STAGE_B_PROMPT_VERSION,
} from "../scoring/infrastructure/prompts";
import { UsageTotals } from "../scoring/infrastructure/openrouter-client";
import { NotifierPort } from "../delivery/domain/ports/notifier.port";
import {
  composeDigest,
  PeriodBlockedEntry,
  ScoredPosting,
} from "../delivery/domain/digest";
import {
  TelegramNotifier,
  TextNotifier,
} from "../delivery/infrastructure/telegram-notifier";
import { loadTelegramConfig } from "../delivery/infrastructure/telegram-config";
import { Taxonomy } from "../market/domain/taxonomy";
import { loadTaxonomy } from "../market/infrastructure/taxonomy-loader";
import { MarketRepository } from "../market/infrastructure/market-repository";
import { composeStudyPlan } from "../market/domain/study-plan";
import { renderStudyPlanText } from "../market/domain/render-study-plan";
import { gapAnalysis } from "../market/domain/gap-analysis";
import {
  PersonalGapScope,
  selectPersonalGapScope,
  unanalyzedAppliedEntries,
} from "../market/domain/personal-gap-scope";
import { recurringGapsFor } from "../market/domain/recurring-gaps";
import { GapAnalysisEntry } from "../market/domain/types";
import { ProfileTrack } from "../profile/domain/profile";

export interface CollectOutcome {
  readonly runId: string;
  readonly collected: number;
  readonly normalized: number;
  /** Dropped by the recency window (ADR-019) — visible so a window that is
   * quietly discarding everything shows up instead of looking like a dead
   * source. */
  readonly tooOld: number;
  /** A raw item that never became a valid `Posting` — either no normalizer
   * is registered for its source (a wiring bug) or the registered
   * normalizer ran and rejected it (docs/audit/AUDIT_REPORT.md AC-012:
   * previously silently dropped, uncounted, in this internal path only —
   * `executeIngestExternal` already counted it). Both cases mean the same
   * thing downstream (no `Posting` to score), so they share one counter. */
  readonly unnormalizable: number;
  /** Total raw items every collector reported receiving this run, summed
   * across queries. `null` when at least one query's collector could not
   * report it — reversing this field's original "undefined contributes 0"
   * convention (AC-012), which made an incomplete run's total indistinguishable
   * from a complete one that happened to sum to the same number
   * (docs/audit PR-014). */
  readonly received: number | null;
  /** Of `received`, how many failed a collector's own item schema before
   * `postings` was ever built. Same `null`-means-unreconcilable convention
   * as `received` (AC-012, docs/audit PR-014). */
  readonly schemaRejected: number | null;
  /** Source(s) that stopped paginating this run because they hit their own
   * cap while more results were plausibly available (AC-013) — a "success"
   * outcome that still left something uncollected. */
  readonly truncatedSources: readonly string[];
  readonly isNew: number;
  readonly alreadySeen: number;
  readonly error?: string;
}

const DEFAULT_QUERY_INTERVAL_MS = 1_500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The testable core of `collect`, independent of argv parsing. The collector
 * is injected — tests exercise this with a stub, no network call, matching
 * docs/07-testing-strategy.md.
 *
 * Takes a **list** of queries and folds them into **one** run row: a
 * collection cycle is one run regardless of how many questions it had to ask
 * the source (`config/criteria.yaml`'s `collection.queries`). Recording one
 * row per query instead would quietly break two things that count runs — the
 * digest's "collected since last delivery" summary, and
 * `evaluateCollectionHealth`, which alerts on consecutive *empty* collection
 * runs and would start firing whenever one of several queries legitimately
 * returned nothing.
 *
 * Partial failure is degraded, not down (principle 1): whatever succeeded is
 * persisted, the first error is reported on the outcome, and the run is
 * marked `failed` only when **every** query failed. One dead query out of
 * four must not look identical to a dead source.
 */
export interface RecencyWindow {
  readonly recencyDays: number;
  readonly backfillDays: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Gap-aware recency window (ADR-019, "the honest fix," deliberately
 * deferred there until a real outage existed to size it against —
 * docs/audit AC-028). No successful `collect` on record means no earlier
 * cycle could have caught the past week, so `backfillDays` applies, same as
 * before. Otherwise the window is measured from the *actual* gap since the
 * last success, not always `recencyDays` — an outage longer than
 * `recencyDays` used to make every posting published during it permanently
 * unreachable, because the very next successful run's window started
 * counting from "now," not from "the last time this succeeded."
 *
 * Bounded both ends: never narrower than `recencyDays` (a normal cycle,
 * gap ≈ the collection interval, still gets the deliberately generous
 * day of overlap), never wider than `backfillDays` (an outage of months
 * does not turn into an unbounded backfill — recovery beyond that is a
 * deliberate manual `--since-days` call, not automatic).
 */
export function computeRecencyWindowDays(
  lastSuccessfulCollectAt: Date | null,
  now: Date,
  recency: RecencyWindow,
): number {
  if (lastSuccessfulCollectAt === null) return recency.backfillDays;
  const gapDays =
    (now.getTime() - lastSuccessfulCollectAt.getTime()) / MS_PER_DAY;
  return Math.min(Math.max(gapDays, recency.recencyDays), recency.backfillDays);
}

/**
 * Resolves the collector for a query's `source`. Production passes
 * `collectorFor`; tests pass a stub so no suite ever touches the network
 * (docs/07-testing-strategy.md).
 */
export type CollectorResolver = (source: string) => CollectorPort | null;

export async function executeCollect(
  db: Db,
  collectors: CollectorResolver,
  queries: readonly unknown[],
  now: () => Date = () => new Date(),
  queryIntervalMs: number = DEFAULT_QUERY_INTERVAL_MS,
  recency?: RecencyWindow,
  triggeredBy: string = "internal",
): Promise<CollectOutcome> {
  const postingsRepo = new PostingsRepository(db);
  const runsRepo = new RunsRepository(db);
  const postingEventsRepo = new PostingEventsRepository(db);
  const recordedAlreadySeen =
    postingEventsRepo.findRecordedCollectFingerprints("already_seen");
  const recordedTooOld =
    postingEventsRepo.findRecordedCollectFingerprints("too_old");

  // Per-source, not one global window (docs/audit PR-003): the previous
  // single `lastSuccessfulCollectAt` read from `findLatestFinished("collect",
  // "success")` let one healthy source's success mark the whole run
  // "success" and silently advance every *other* source's recovery clock
  // too — a real four-day Sólides outage while Gupy stayed healthy would
  // have looked like nothing happened, and Sólides's first run back would
  // have received only the ordinary one-day window, permanently losing
  // three days of postings. Each source's cutoff is computed lazily, from
  // its own history, the first time a query for it is seen this run —
  // read BEFORE this run is started (via `findLastSuccessfulSourceCollectAt`,
  // which only ever looks at already-finished runs), or it would find
  // itself. Memoized per source so a source with several queries (per-city
  // Gupy queries) computes its window once, not once per query.
  const windowDaysCache = new Map<string, number | null>();
  function windowDaysForSource(source: string): number | null {
    const cached = windowDaysCache.get(source);
    if (cached !== undefined) return cached;
    const windowDays = recency
      ? computeRecencyWindowDays(
          runsRepo.findLastSuccessfulSourceCollectAt(source),
          now(),
          recency,
        )
      : null;
    windowDaysCache.set(source, windowDays);
    return windowDays;
  }

  const cutoffCache = new Map<string, Date | null>();
  function cutoffForSource(source: string): Date | null {
    const cached = cutoffCache.get(source);
    if (cached !== undefined) return cached;
    const windowDays = windowDaysForSource(source);
    const cutoff =
      windowDays === null
        ? null
        : new Date(now().getTime() - windowDays * 24 * 60 * 60 * 1000);
    cutoffCache.set(source, cutoff);
    return cutoff;
  }

  /**
   * Closes ADR-079's deferred backfill gap (ADR-083): when a manual
   * `--since-days` run or outage recovery widens a source's effective window
   * beyond a query's configured `maxAgeDays` (e.g. InfoJobs's `Antiguedad`
   * facet), pass the widened ceiling to the collector so it does not silently
   * filter out the exact window being recovered. Never narrows a configured
   * `maxAgeDays`, and never injects `maxAgeDays` on queries that omitted it.
   */
  function effectiveQueryFor(query: unknown, source: string): unknown {
    if (
      typeof query !== "object" ||
      query === null ||
      !("maxAgeDays" in query)
    ) {
      return query;
    }
    const configured = (query as { maxAgeDays?: unknown }).maxAgeDays;
    const windowDays = windowDaysForSource(source);
    if (
      typeof configured === "number" &&
      windowDays !== null &&
      windowDays > configured
    ) {
      return { ...query, maxAgeDays: Math.ceil(windowDays) };
    }
    return query;
  }

  const runId = runsRepo.start("collect", now(), triggeredBy);

  let collected = 0;
  let normalized = 0;
  let isNew = 0;
  let alreadySeen = 0;
  let failures = 0;
  let tooOld = 0;
  let unnormalizable = 0;
  // `null` means at least one query this run could not report a
  // reconcilable count (docs/audit PR-014) — reversing this same
  // variable's prior "undefined contributes 0" convention, which made an
  // incomplete run's total look exactly like a complete one that happened
  // to add up the same way. Once null, stays null: one unreconcilable
  // query taints the whole run's total, since a partial sum mislabeled as
  // complete is worse than an honest "unknown."
  let received: number | null = 0;
  let schemaRejected: number | null = 0;
  let firstError: string | undefined;
  // Which source(s) actually failed this run (docs/11-known-issues.md B2) —
  // a Set because the same source can appear in several queries
  // (config/criteria.yaml's per-city Gupy queries) and should only be
  // reported once.
  const failedSources = new Set<string>();
  // Which source(s) reported truncation this run (docs/audit AC-013) — a Set
  // for the same reason failedSources is: the same source can appear in
  // several queries.
  const truncatedSources = new Set<string>();
  // Every source at least one query targeted this run (docs/audit PR-003) —
  // what makes `findLastSuccessfulSourceCollectAt` able to tell "this source
  // was queried and failed" apart from "this source was never queried".
  const attemptedSources = new Set<string>();
  const sourceQueryStats: Readonly<Record<string, unknown>>[] = [];

  // Same bookkeeping guarantee `executeDeliver` documents: a throw between
  // `start` and `finish` must not leave the row open. Collectors cannot throw
  // (principle 1) and the normalizers use `safeParse`, so the realistic
  // trigger here is the database itself — a locked or full disk mid-upsert.
  // Narrower than the deliver case, identical in consequence.
  try {
    for (const [index, query] of queries.entries()) {
      // The collector's own interval only spaces out pages *within* one query,
      // so the gap between queries is this loop's responsibility (CLAUDE.md §6).
      if (index > 0 && queryIntervalMs > 0) await sleep(queryIntervalMs);

      // `source` decides who fetches, exactly as `RawPosting.source` decides
      // who normalizes. A query naming a source this build cannot collect from
      // is a config error, reported rather than skipped.
      const source =
        typeof query === "object" && query !== null && "source" in query
          ? String((query as { source?: unknown }).source ?? "gupy")
          : "gupy";
      attemptedSources.add(source);
      const collector = collectors(source);
      if (!collector) {
        failures += 1;
        failedSources.add(source);
        firstError ??= `No collector registered for source "${source}"`;
        sourceQueryStats.push({
          queryIndex: index,
          source,
          received: null,
          schemaRejected: null,
          businessRejected: null,
          normalized: 0,
          normalizationRejected: 0,
          tooOld: 0,
          isNew: 0,
          alreadySeen: 0,
          truncated: false,
          error: "collector_missing",
        });
        continue;
      }

      const result = await collector.collect(effectiveQueryFor(query, source));
      const beforeNormalized = normalized;
      const beforeUnnormalizable = unnormalizable;
      const beforeTooOld = tooOld;
      const beforeNew = isNew;
      const beforeAlreadySeen = alreadySeen;
      collected += result.postings.length;
      received =
        result.receivedCount === undefined || received === null
          ? null
          : received + result.receivedCount;
      schemaRejected =
        result.schemaRejectedCount === undefined || schemaRejected === null
          ? null
          : schemaRejected + result.schemaRejectedCount;
      if (result.truncated) truncatedSources.add(source);
      if ((result.schemaRejectedCount ?? 0) > 0) {
        postingEventsRepo.record({
          runId,
          source,
          stage: "collect",
          outcome: "schema_rejected",
          reason: `${result.schemaRejectedCount} raw item(s) rejected by collector schema`,
          metadata: { count: result.schemaRejectedCount },
          occurredAt: result.collectedAt,
        });
      }

      if (result.error) {
        failures += 1;
        failedSources.add(source);
        firstError ??= result.error.message;
        // No `continue` here (docs/audit AC-004): a page-2+ failure still
        // leaves `result.postings` holding whatever pages already
        // succeeded, and those are real, valid postings — normalizing and
        // persisting them below is not a consolation prize, it is the
        // point. The run is still recorded failed via `failures`/
        // `failedSources` above; only the postings survive.
      }

      const collectedAt = now();
      const cutoff = cutoffForSource(source);
      const persistable: { readonly posting: Posting }[] = [];
      for (const raw of result.postings) {
        // Dispatch by the source the payload declares, not by which collector
        // was passed in — an unregistered source is a wiring bug, and saying
        // so beats dropping every posting and looking like an empty source.
        //
        // Raw-stage events use source/sourceId and a nullable fingerprint;
        // this preserves the rejection even when no Posting can be built.
        const normalize = normalizerFor(raw.source);
        if (!normalize) {
          firstError ??= `No normalizer registered for source "${raw.source}"`;
          failedSources.add(raw.source);
          unnormalizable += 1;
          postingEventsRepo.record({
            runId,
            source: raw.source,
            sourceId: raw.sourceId,
            stage: "collect",
            outcome: "normalizer_missing",
            reason: `No normalizer registered for source "${raw.source}"`,
            occurredAt: collectedAt,
          });
          continue;
        }
        const posting = normalize(raw, collectedAt);
        if (!posting) {
          // The normalizer ran and rejected this item — same downstream
          // consequence as "no normalizer registered" above (no `Posting`
          // to score), previously uncounted here (AC-012).
          unnormalizable += 1;
          postingEventsRepo.record({
            runId,
            source: raw.source,
            sourceId: raw.sourceId,
            stage: "collect",
            outcome: "normalization_rejected",
            occurredAt: collectedAt,
          });
          continue;
        }
        // A posting the source never dated passes: absence of a date is not
        // evidence of an old posting, the same leniency ADR-011 applies to an
        // unknown location/workMode.
        if (
          cutoff !== null &&
          posting.publishedAt !== null &&
          posting.publishedAt.getTime() < cutoff.getTime()
        ) {
          // Recency gates discovery, not evidence that a stored vacancy is
          // still advertised. Otherwise ADR-066's lastSeenAt rescue can never
          // work for dated in-process sources after their first day.
          postingsRepo.markSeenIfPresent(posting.fingerprint, collectedAt);
          tooOld += 1;
          // Collection had no posting_events coverage at all before this
          // (docs/audit PR-021) — a posting dropped here previously left
          // no trace beyond the run-level `tooOldCount` aggregate, giving
          // no way to answer "why isn't this specific posting in the
          // corpus" the way prefilter/score/dedup already can. Recorded once
          // per fingerprint so 4-hourly sweeps do not append duplicate rows.
          if (!recordedTooOld.has(posting.fingerprint)) {
            recordedTooOld.add(posting.fingerprint);
            postingEventsRepo.record({
              runId,
              fingerprint: posting.fingerprint,
              source: posting.source,
              sourceId: posting.sourceId,
              stage: "collect",
              outcome: "too_old",
              reason: `publishedAt ${posting.publishedAt.toISOString()} before cutoff ${cutoff.toISOString()}`,
              occurredAt: collectedAt,
            });
          }
          continue;
        }
        normalized += 1;
        persistable.push({ posting });
      }
      const persisted = postingsRepo.upsertMany(
        persistable.map(({ posting }) => posting),
      );
      persisted.forEach(({ wasNew }, index) => {
        const posting = persistable[index]!.posting;
        if (wasNew) {
          isNew += 1;
          postingEventsRepo.record({
            runId,
            fingerprint: posting.fingerprint,
            source: posting.source,
            sourceId: posting.sourceId,
            stage: "collect",
            outcome: "new",
            reason: null,
            occurredAt: collectedAt,
          });
        } else {
          alreadySeen += 1;
          if (!recordedAlreadySeen.has(posting.fingerprint)) {
            recordedAlreadySeen.add(posting.fingerprint);
            postingEventsRepo.record({
              runId,
              fingerprint: posting.fingerprint,
              source: posting.source,
              sourceId: posting.sourceId,
              stage: "collect",
              outcome: "already_seen",
              reason: null,
              occurredAt: collectedAt,
            });
          }
        }
      });
      sourceQueryStats.push({
        queryIndex: index,
        source,
        received: result.receivedCount ?? null,
        schemaRejected: result.schemaRejectedCount ?? null,
        businessRejected: result.businessRejectedCount ?? null,
        collectorReturned: result.postings.length,
        normalized: normalized - beforeNormalized,
        normalizationRejected: unnormalizable - beforeUnnormalizable,
        tooOld: tooOld - beforeTooOld,
        isNew: isNew - beforeNew,
        alreadySeen: alreadySeen - beforeAlreadySeen,
        truncated: result.truncated ?? false,
        error: result.error?.message ?? null,
      });
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    runsRepo.finish(runId, now(), "failed", {
      collectedCount: collected,
      normalizedCount: normalized,
      newCount: isNew,
      alreadySeenCount: alreadySeen,
      tooOldCount: tooOld,
      unnormalizableCount: unnormalizable,
      receivedCount: received,
      schemaRejectedCount: schemaRejected,
      failureReason: firstError ?? message,
      failedSources: [...failedSources],
      truncatedSources: [...truncatedSources],
      attemptedSources: [...attemptedSources],
      sourceQueryStats,
    });
    throw cause;
  }

  const allFailed = failures === queries.length;
  runsRepo.finish(runId, now(), allFailed ? "failed" : "success", {
    collectedCount: collected,
    normalizedCount: normalized,
    newCount: isNew,
    alreadySeenCount: alreadySeen,
    tooOldCount: tooOld,
    unnormalizableCount: unnormalizable,
    receivedCount: received,
    schemaRejectedCount: schemaRejected,
    failureReason: firstError ?? null,
    failedSources: [...failedSources],
    truncatedSources: [...truncatedSources],
    attemptedSources: [...attemptedSources],
    sourceQueryStats,
  });

  return {
    runId,
    collected,
    normalized,
    tooOld,
    unnormalizable,
    received,
    schemaRejected,
    truncatedSources: [...truncatedSources],
    isNew,
    alreadySeen,
    ...(firstError === undefined ? {} : { error: firstError }),
  };
}

export interface ExternalRawPosting {
  readonly sourceId: string;
  readonly payload: unknown;
}

export interface IngestExternalOutcome {
  readonly runId: string;
  readonly collected: number;
  readonly normalized: number;
  readonly unnormalizable: number;
  readonly isNew: number;
  readonly alreadySeen: number;
}

/**
 * The item's `payload`, or — when the caller sent no `payload` key at all —
 * the item itself.
 *
 * `ExternalRawPosting`'s documented shape is `{ sourceId, payload }`, and
 * `collectors/indeed/collect.py` sends exactly that. n8n (ADR-029) is not
 * this repository's code, and `docs/11-known-issues.md` B15 could not
 * establish from the stored evidence which shape it actually sends: every
 * rejected LinkedIn item recorded `source_id` as **null**, not `""`, which
 * rules out an envelope carrying an empty `sourceId` but leaves two
 * possibilities equally supported — an envelope with a `payload` and no
 * `sourceId`, or a flat item with neither.
 *
 * B15's fix addressed the first. This addresses the second, so the
 * LinkedIn path works whichever is true rather than depending on a
 * hypothesis that could not be confirmed. Purely additive: a caller that
 * does send `payload` is completely unaffected, so Indeed's behaviour is
 * unchanged.
 *
 * The `payloadKeys` diagnostic below is what will finally say which shape
 * n8n really sends, on the next real delivery — at which point this
 * fallback can be kept as tolerance or removed as dead, deliberately,
 * with evidence.
 */
function payloadOf(raw: ExternalRawPosting): unknown {
  return raw.payload === undefined ? raw : raw.payload;
}

/**
 * The message to store in `runs.failure_reason` for a caught throw (ADR-067).
 *
 * A run row saying `outcome: failed, failure_reason: null` states that
 * something went wrong and refuses to say what — which is how the
 * 2026-08-25 delivery failure (docs/11 B20) was read as an LLM problem for a
 * day, the logs being full of unrelated OpenRouter timeouts at the time.
 * Every `failed` path already holds the reason; this is just the shared way
 * of turning it into a string.
 */
function failureMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Route names in a URL path (`jobs`, `view`, `comm`, `e`, `v2`) describe the
 * shape of a link; the numeric id in `/jobs/view/4451703964/` and anything
 * opaque describe *which* posting, or worse, which account. Only the former
 * survives into event metadata.
 *
 * The 20-character ceiling is what separates a route name from a token: no
 * real route segment observed on any source is longer, and an id long enough
 * to identify something is. Anything failing that test becomes `<opaque>`
 * rather than being reported.
 */
function describePathSegment(segment: string): string {
  if (/^\d+$/.test(segment)) return "<digits>";
  // Letters and hyphens only, and short. Length alone was the wrong
  // discriminator: many tracking tokens are short base62, so a segment like
  // `2Fabcd1234efgh` passed the old ≤20-character alphanumeric test and was
  // stored verbatim — the exact opposite of what this function's own
  // contract promises (ADR-064: the value must not be stored). Requiring no
  // digits is what actually separates a route name (`jobs`, `view`, `comm`)
  // from an identifier.
  if (segment.length <= 20 && /^[a-z-]+$/i.test(segment)) {
    return segment.toLowerCase();
  }
  return "<opaque>";
}

/** Keys under which a source might carry the posting's link, lowercased —
 * `payloadOf` hands over whatever the caller sent, and only ADR-029's
 * LinkedIn path calls its field `link`. */
const LINK_KEYS = ["link", "url", "joburl", "sourceurl", "applyurl"] as const;

/**
 * Structural description of a candidate link — never the link itself.
 *
 * `docs/11-known-issues.md` B15 was closed on the hypothesis that field
 * casing was the whole problem, and it was not: real ingest runs kept
 * discarding 100% of LinkedIn afterwards (2026-08-18 through 2026-08-26, 37
 * postings). `payloadKeys` proved the casing fix worked — the recorded keys
 * are `Title`/`Company`/`Link`, which `lowercaseKeys` now accepts — which
 * leaves exactly one rejection point: `normalizeLinkedinAlertJob`'s
 * `if (!sourceId) return null`, reached when `deriveSourceIdFromLink` finds
 * no `/jobs/view/<digits>` in `link`. Confirmed against the current
 * normalizer: a canonical or `/comm/`-prefixed link normalizes, while an
 * empty, null, or email-tracking-redirect link does not.
 *
 * Which of those the caller actually sends cannot be read from anything
 * stored, because the value itself must not be stored: a LinkedIn alert
 * email's tracking URL carries query parameters identifying the recipient's
 * account, and docs/08's "no personal data" boundary covers event metadata
 * as much as log lines. `host` and a masked `pathTemplate` are route facts,
 * not identity; the query string is reported as present or absent and never
 * read. That is enough to tell `/jobs/view/<digits>` from `/e/v2`, which is
 * the only question the fix depends on.
 *
 * `hasJobsViewPath` answers `deriveSourceIdFromLink`'s exact predicate
 * directly, so the next real ingest says whether the link is the problem
 * without anyone having to infer it from `pathTemplate`.
 */
export function describeUrlShape(
  value: unknown,
): Readonly<Record<string, unknown>> {
  if (value === undefined) return { kind: "absent" };
  if (value === null) return { kind: "null" };
  if (typeof value !== "string") {
    return { kind: "not-a-string", valueType: typeof value };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return { kind: "empty" };

  // The predicate `deriveSourceIdFromLink` actually applies, evaluated on the
  // raw string so it holds even for a value `new URL` cannot parse.
  const hasJobsViewPath = /\/jobs\/view\/\d+/.test(trimmed);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { kind: "unparseable", hasJobsViewPath };
  }
  const pathTemplate = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .slice(0, 8)
    .map(describePathSegment);
  return {
    kind: "url",
    host: url.host,
    pathTemplate: `/${pathTemplate.join("/")}`,
    hasQuery: url.search.length > 0,
    hasJobsViewPath,
  };
}

/**
 * Content-free structural summary of a rejected external-ingest item —
 * field *names*, never values (docs/08-observability.md's boundary around
 * log lines applies equally to event metadata). Added after
 * `docs/11-known-issues.md` B15: a whole batch of real LinkedIn postings
 * was silently discarded for days because `unnormalizable_count` and the
 * `normalization_rejected` event carried no information about *why* — only
 * a direct read of the caller's actual field-casing bug (found by pasting
 * a real payload) explained it. This is what should have made that
 * diagnosable from the database alone.
 *
 * `linkShape` (ADR-064) is the second round of the same lesson: `payloadKeys`
 * was enough to clear the schema of blame but not to name what replaced it,
 * because the failing field's *value* — not its name — is what the
 * normalizer rejects on.
 */
function describeUnnormalizablePayload(
  raw: ExternalRawPosting,
): Readonly<Record<string, unknown>> {
  const hasSourceId =
    typeof raw.sourceId === "string" && raw.sourceId.trim().length > 0;
  // `payloadOf`, not `raw.payload`: this must describe what was actually
  // handed to the normalizer, or it misreports the exact case it exists to
  // explain — a flat item would record `payloadType: "undefined"` and no
  // keys at all, which is precisely the shape B15 needed named.
  const payload = payloadOf(raw);
  // Recorded so the two shapes stay distinguishable in the event row even
  // though both now normalize (B15's audit correction).
  const envelopeShape = raw.payload === undefined ? "flat" : "wrapped";
  if (payload === null || typeof payload !== "object") {
    return { hasSourceId, envelopeShape, payloadType: typeof payload };
  }
  const entries = payload as Record<string, unknown>;
  // Matched case-insensitively for the same reason the schema lowercases its
  // keys: the real n8n payload sends `Link`, not `link` (B15).
  const linkKey = Object.keys(entries).find((key) =>
    (LINK_KEYS as readonly string[]).includes(key.toLowerCase()),
  );
  return {
    hasSourceId,
    envelopeShape,
    payloadType: "object",
    payloadKeys: Object.keys(entries).sort(),
    // Absent, rather than a `kind: "absent"` shape, when the payload carries
    // no link-ish key at all — `payloadKeys` already says that, and a field
    // that means two different kinds of nothing is worse than no field.
    ...(linkKey === undefined
      ? {}
      : { linkKey, linkShape: describeUrlShape(entries[linkKey]) }),
  };
}

/**
 * The testable core of the external-ingest endpoint (ADR-027) — a source
 * that fetches outside this process (jobspy, in an ephemeral container on
 * Atlas's host, never inside the app container) and hands over already-
 * fetched raw postings instead of this process making the network call
 * itself. Everything after "already have the raw payloads" is identical to
 * `executeCollect`'s inner loop: normalize, upsert, count.
 *
 * `normalize` is passed in already resolved, not looked up by `source`
 * internally — the caller (`RunsService.ingestExternal`) rejects an
 * unregistered source with 400 before a run row is even opened, since every
 * item would be unnormalizable and starting a run to record that is not
 * useful. This function's contract is simpler as a result: given a working
 * normalizer, normalize and store this exact batch.
 *
 * No recency-window filtering (ADR-019/`executeCollect`'s `cutoff`) —
 * deliberately out of scope for v1. The pre-filter's `maxAgeDays`
 * (ADR-011 Amendment 4) already bounds what reaches the LLM regardless of
 * which stage a posting entered through, so skipping the window here costs
 * extra storage of an old posting, never extra LLM spend — see ADR-027's
 * consequences.
 *
 * Bookkeeping matches `executeCollect`/`executeDedup`: the run row closes
 * as `failed` before a throw is re-raised, never left open (#49).
 *
 * `truncated` (docs/audit PR-015, ADR-027 Amendment 1) carries forward
 * whether the *caller* — the host-side process that actually talked to the
 * source — hit its own configured cap this run: jobspy's `results_wanted`,
 * or Catho's `MAX_PAGES_PER_RUN` leaving title-matched candidates
 * unfetched. This process never sees the source's raw response, so unlike
 * `GupyCollector`/`CieeCollector`/`SolidesCollector` it cannot detect
 * truncation itself — it can only record what the caller already knows,
 * the same way `attemptedSources`/`failedSources` are supplied rather than
 * derived for every other run kind.
 */
export async function executeIngestExternal(
  db: Db,
  source: string,
  normalize: Normalizer,
  postings: readonly ExternalRawPosting[],
  now: () => Date = () => new Date(),
  truncated: boolean = false,
  triggeredBy: string = "internal",
): Promise<IngestExternalOutcome> {
  const postingsRepo = new PostingsRepository(db);
  const runsRepo = new RunsRepository(db);
  const postingEventsRepo = new PostingEventsRepository(db);
  const runId = runsRepo.start("collect", now(), triggeredBy);

  let normalized = 0;
  let unnormalizable = 0;
  let isNew = 0;
  let alreadySeen = 0;
  const truncatedSources = truncated ? [source] : [];

  try {
    const collectedAt = now();
    const persistable: {
      readonly posting: Posting;
      readonly sourceId: string;
    }[] = [];
    for (const raw of postings) {
      const posting = normalize(
        { source, sourceId: raw.sourceId, payload: payloadOf(raw) },
        collectedAt,
      );
      if (!posting) {
        unnormalizable += 1;
        postingEventsRepo.record({
          runId,
          source,
          sourceId: raw.sourceId,
          stage: "collect",
          outcome: "normalization_rejected",
          occurredAt: collectedAt,
          metadata: describeUnnormalizablePayload(raw),
        });
        continue;
      }
      normalized += 1;
      persistable.push({ posting, sourceId: raw.sourceId });
    }
    const persisted = postingsRepo.upsertMany(
      persistable.map(({ posting }) => posting),
    );
    const recordedExternalAlreadySeen =
      postingEventsRepo.findRecordedCollectFingerprints("already_seen");
    persisted.forEach(({ wasNew }, index) => {
      const item = persistable[index]!;
      if (wasNew) {
        isNew += 1;
        postingEventsRepo.record({
          runId,
          fingerprint: item.posting.fingerprint,
          source,
          sourceId: item.sourceId,
          stage: "collect",
          outcome: "new",
          occurredAt: collectedAt,
        });
      } else {
        alreadySeen += 1;
        if (!recordedExternalAlreadySeen.has(item.posting.fingerprint)) {
          recordedExternalAlreadySeen.add(item.posting.fingerprint);
          postingEventsRepo.record({
            runId,
            fingerprint: item.posting.fingerprint,
            source,
            sourceId: item.sourceId,
            stage: "collect",
            outcome: "already_seen",
            occurredAt: collectedAt,
          });
        }
      }
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    runsRepo.finish(runId, now(), "failed", {
      collectedCount: postings.length,
      normalizedCount: normalized,
      // Without this the run row read `collected: N, normalized: 0,
      // unnormalizable: 0` — arithmetically impossible, and exactly the row
      // that made LinkedIn's 100% loss look like "the source sent nothing"
      // for eight days. `executeCollect` has always passed it; this path
      // computed the same number and dropped it on the floor, surviving only
      // inside `sourceQueryStats.normalizationRejected`.
      unnormalizableCount: unnormalizable,
      newCount: isNew,
      alreadySeenCount: alreadySeen,
      truncatedSources,
      attemptedSources: [source],
      failureReason: message,
      sourceQueryStats: [
        {
          queryIndex: 0,
          source,
          received: null,
          schemaRejected: null,
          businessRejected: null,
          collectorReturned: postings.length,
          normalized,
          normalizationRejected: unnormalizable,
          isNew,
          alreadySeen,
          truncated,
          error: message,
        },
      ],
    });
    throw cause;
  }

  runsRepo.finish(runId, now(), "success", {
    collectedCount: postings.length,
    normalizedCount: normalized,
    // See the `failed` path above: same omission, same consequence.
    unnormalizableCount: unnormalizable,
    newCount: isNew,
    alreadySeenCount: alreadySeen,
    truncatedSources,
    attemptedSources: [source],
    sourceQueryStats: [
      {
        queryIndex: 0,
        source,
        received: null,
        schemaRejected: null,
        businessRejected: null,
        collectorReturned: postings.length,
        normalized,
        normalizationRejected: unnormalizable,
        isNew,
        alreadySeen,
        truncated,
        error: null,
      },
    ],
  });

  return {
    runId,
    collected: postings.length,
    normalized,
    unnormalizable,
    isNew,
    alreadySeen,
  };
}

export interface DedupOutcome {
  readonly runId: string;
  readonly scanned: number;
  readonly markedDuplicate: number;
  /** How many shadow candidates layer 2 logged this pass (docs/audit
   * PR-006) — none of them excluded, all of them recorded as
   * `posting_events` for review. */
  readonly shadowCandidateCount: number;
  readonly comparisonTruncatedCount: number;
}

/**
 * Records one `posting_events` row per shadow candidate `dedupSimilarPostings`
 * found (docs/audit PR-006, ADR-010 Amendment 3) — the auditability half of
 * shadow mode. `reason` carries everything a human needs to judge the call
 * without re-running anything: the canonical it would have merged into, the
 * two titles compared, and the computed similarity score.
 */
function recordShadowDuplicateEvents(
  postingEventsRepo: PostingEventsRepository,
  runId: string,
  candidates: readonly ShadowDuplicateCandidate[],
  occurredAt: Date,
): void {
  if (candidates.length === 0) return;
  const recorded = postingEventsRepo.findRecordedShadowDuplicateKeys();
  for (const candidate of candidates) {
    const reason =
      `similarity ${candidate.similarity.toFixed(2)} to ${candidate.canonicalFingerprint} ` +
      `("${candidate.candidateTitle}" vs "${candidate.canonicalTitle}")`;
    const key = `${candidate.candidateFingerprint}\0${reason}`;
    if (recorded.has(key)) continue;
    recorded.add(key);
    postingEventsRepo.record({
      runId,
      fingerprint: candidate.candidateFingerprint,
      stage: "dedup-similarity",
      outcome: "shadow_candidate",
      reason,
      occurredAt,
    });
  }
}

/** The testable core of `dedup`. Touches only PostingsRepository — no
 * collector, no network, at all. */
export function executeDedup(
  db: Db,
  config: DedupConfig = DEFAULT_DEDUP_CONFIG,
  now: () => Date = () => new Date(),
  triggeredBy: string = "internal",
): DedupOutcome {
  const postingsRepo = new PostingsRepository(db);
  const runsRepo = new RunsRepository(db);
  const postingEventsRepo = new PostingEventsRepository(db);
  const runId = runsRepo.start("dedup", now(), triggeredBy);

  let outcome;
  try {
    outcome = dedupSimilarPostings(postingsRepo, config);
  } catch (cause) {
    // See `executeCollect` — the row is closed before the throw is re-raised
    // so an open `finishedAt: null` can only ever mean "still running".
    runsRepo.finish(runId, now(), "failed", {
      duplicateCount: 0,
      failureReason: failureMessage(cause),
    });
    throw cause;
  }

  recordShadowDuplicateEvents(
    postingEventsRepo,
    runId,
    outcome.shadowCandidates,
    now(),
  );
  if (outcome.comparisonTruncatedCount > 0) {
    postingEventsRepo.record({
      runId,
      stage: "dedup-similarity",
      outcome: "comparison_bound_reached",
      metadata: { postingCount: outcome.comparisonTruncatedCount },
      occurredAt: now(),
    });
  }

  runsRepo.finish(runId, now(), "success", {
    duplicateCount: outcome.markedDuplicate,
  });

  return {
    runId,
    scanned: outcome.scanned,
    markedDuplicate: outcome.markedDuplicate,
    shadowCandidateCount: outcome.shadowCandidates.length,
    comparisonTruncatedCount: outcome.comparisonTruncatedCount,
  };
}

/**
 * `executeDeliver`'s own dedup pass, atomic with the scoring-candidate claim
 * that follows it (docs/audit PR-004) — the fix for "dedup-before-delivery
 * is not an atomic admission barrier." The plain `executeDedup(db, ...)`
 * used before this ADR left a real gap: dedup ran, committed, and only
 * *afterward* did `findUnnotified()` read the candidate set in a separate
 * query — a window in which a concurrent process's insert (external ingest,
 * or a second `deliver` invocation `RunLock` cannot see across processes)
 * could add a near-duplicate that this run's dedup pass never evaluated, yet
 * which was still eligible for paid Stage A/B scoring.
 *
 * Wrapping `dedupSimilarPostings` and `claimForScoring` in one
 * `db.transaction()` closes that window: `better-sqlite3` serializes write
 * transactions at the file level, so any other process's own write
 * transaction is fully before or fully after this whole unit, never
 * interleaved partway through it (the same guarantee
 * `PostingsRepository.upsert`'s docstring already relies on for a different
 * invariant). A posting inserted by another process during this transaction
 * simply is not visible to either half of it, and is correctly left
 * unclaimed for the next run's own atomic pass.
 */
function executeDedupAndClaim(
  db: Db,
  dedupConfig: DedupConfig,
  scoringRunId: string,
  now: () => Date,
  triggeredBy: string,
): DedupOutcome & { readonly claimed: readonly Posting[] } {
  const runsRepo = new RunsRepository(db);
  const dedupRunId = runsRepo.start("dedup", now(), triggeredBy);

  let outcome: DedupSimilarPostingsOutcome;
  let claimed: readonly Posting[];
  try {
    const result = db.transaction((tx) => {
      const txRepo = new PostingsRepository(tx);
      const txPostingEventsRepo = new PostingEventsRepository(tx);
      const dedupOutcome = dedupSimilarPostings(txRepo, dedupConfig);
      recordShadowDuplicateEvents(
        txPostingEventsRepo,
        dedupRunId,
        dedupOutcome.shadowCandidates,
        now(),
      );
      if (dedupOutcome.comparisonTruncatedCount > 0) {
        txPostingEventsRepo.record({
          runId: dedupRunId,
          stage: "dedup-similarity",
          outcome: "comparison_bound_reached",
          metadata: {
            postingCount: dedupOutcome.comparisonTruncatedCount,
          },
          occurredAt: now(),
        });
      }
      const claimedPostings = txRepo.claimForScoring(scoringRunId, now());
      return { dedupOutcome, claimedPostings };
    });
    outcome = result.dedupOutcome;
    claimed = result.claimedPostings;
  } catch (cause) {
    runsRepo.finish(dedupRunId, now(), "failed", {
      duplicateCount: 0,
      failureReason: failureMessage(cause),
    });
    throw cause;
  }

  runsRepo.finish(dedupRunId, now(), "success", {
    duplicateCount: outcome.markedDuplicate,
  });

  return {
    runId: dedupRunId,
    scanned: outcome.scanned,
    markedDuplicate: outcome.markedDuplicate,
    shadowCandidateCount: outcome.shadowCandidates.length,
    comparisonTruncatedCount: outcome.comparisonTruncatedCount,
    claimed,
  };
}

export interface DeliverOutcome {
  readonly runId: string;
  readonly filtered: number;
  readonly scored: number;
  readonly delivered: number;
  readonly error?: string;
  /** docs/11-known-issues.md C1: set when a cancel request (not a failure)
   * stopped the scoring loop early. Whatever scored before the request was
   * observed was still delivered normally -- `delivered` above already
   * reflects that -- this only distinguishes "stopped on purpose" from
   * `error`'s "stopped because something broke" for a caller that cares. */
  readonly cancelled?: boolean;
}

/**
 * A posting whose scoring keeps failing run after run stops being retried
 * automatically once it has failed this many consecutive times (docs/audit
 * PR-002) — the same "give up after five" ceiling this project already uses
 * for Catho's checkpoint quarantine, chosen for the same reason: enough
 * attempts to absorb a multi-day transient provider outage, not so many that
 * a permanently malformed posting spends a model call every night forever.
 * A posting that hits the ceiling is marked notified with
 * `max_retries_exceeded` rather than retried again automatically — recovery
 * from there is manual (fix the underlying problem and re-run, or discard).
 */
export const DEFAULT_MAX_SCORE_FAILURES = 5;

/**
 * The testable core of `deliver`: dedup+claim → pre-filter → score → compose
 * → notify. `executeDedupAndClaim` (docs/audit PR-004, ADR-040) atomically
 * claims every active, not-yet-notified, not-already-claimed posting as this
 * run's own candidate set in the same transaction as the dedup pass — a
 * persisted admission barrier a second process's own claim attempt cannot
 * see past, unlike a plain read. A posting that fails the pre-filter or
 * scores `discard`, or that this run claimed but a permanent transport
 * failure (ADR-039) stopped it from ever reaching, has its claim released
 * (`releaseUnresolvedClaims`) rather than marked notified — it stays a
 * candidate for the next run's own claim, the same "corpus is never
 * deleted" discipline the rest of the pipeline follows (ADR-007). Only
 * postings that actually appear in a *successfully sent* digest are marked
 * notified, so a failed send never causes a silent skip (ADR-007's re-run
 * test).
 *
 * A posting whose scoring *fails* is the one deliberate exception to "in the
 * digest means notified" (docs/audit PR-002, ADR-038): failure is reported,
 * but `notifiedAt` is left null and its claim released, so the posting is
 * eligible for the next run's claim and gets a fresh attempt — up to
 * `maxScoreFailures`, after which it is marked notified with
 * `max_retries_exceeded` so it stops being retried automatically. Before
 * ADR-038, every entry in the digest was marked notified unconditionally,
 * so a transient provider failure permanently removed a posting from future
 * scoring the moment its one failure message was delivered.
 *
 * `collected`/`deduplicated` in the run summary are read from `collect` and
 * `dedup` runs since the last successful delivery, not from this run
 * itself — this run does not collect. `deduplicated` approximates "new
 * postings surviving dedup" as `newCount - duplicateCount` over that window,
 * clamped at zero, rather than joining against which specific postings were
 * marked duplicate; exact enough for a summary line, not for accounting.
 */
export async function executeDeliver(
  db: Db,
  scorer: ScorerPort,
  notifier: NotifierPort,
  criteria: Criteria,
  profile: Profile,
  /** Present only when `scorer` is backed by `OpenRouterClient` — read once
   * after scoring completes and persisted onto this run's row so "what did
   * tonight's run cost" is answerable from `runs` itself, not only from a
   * separately-run calibration script (docs/audit AC-015). */
  getUsage?: () => UsageTotals,
  now: () => Date = () => new Date(),
  /** docs/audit AC-005: external ingest (Indeed/Catho/LinkedIn) upserts
   * into `postings` without ever running similarity dedup itself — only the
   * scheduler's own collection cycle does that, on its own schedule. A
   * posting ingested after the last scheduled dedup could otherwise reach
   * paid Stage A/B scoring never having been compared against an
   * already-active near-duplicate. `deliver()` now runs `executeDedup` as
   * its own first step, so every entry path funnels through the same
   * barrier immediately before scoring, regardless of how the posting
   * arrived. */
  dedupConfig: DedupConfig = DEFAULT_DEDUP_CONFIG,
  /** docs/audit PR-002 — see `DEFAULT_MAX_SCORE_FAILURES`. A parameter,
   * not only a constant, so a test can reach the ceiling without seeding
   * five real runs' worth of failures. */
  maxScoreFailures: number = DEFAULT_MAX_SCORE_FAILURES,
  triggeredBy: string = "internal",
  /** docs/11-known-issues.md C1. Polled once per posting in the scoring
   * loop below -- the caller decides what "requested" means (`RunLock`'s
   * in-memory flag for the real server; a test's own closure). Defaults to
   * never cancelling, so every existing caller that does not pass this is
   * unaffected. */
  isCancelRequested: () => boolean = () => false,
  /**
   * ADR-078. Present only when the caller can supply it (the scheduler and
   * the API both can; the CLI's own `deliver` command and every test that
   * predates this cannot) — without it the digest omits the recurring-gap
   * line entirely rather than rendering a hollow one, so no existing caller
   * changes behaviour by not passing it.
   */
  taxonomy?: Taxonomy,
): Promise<DeliverOutcome> {
  const postingsRepo = new PostingsRepository(db);
  const runsRepo = new RunsRepository(db);
  const postingEventsRepo = new PostingEventsRepository(db);
  const runId = runsRepo.start("scoreAndDeliver", now(), triggeredBy);

  // Read fresh right before each `finish()` call below — the client's
  // running totals as of that moment, best-effort even when scoring never
  // completed (the catch branch calls this too, reflecting whatever usage
  // accrued before the failure).
  function usageCounts(): Partial<RunCounts> {
    const usage = getUsage?.();
    if (!usage) return {};
    return {
      llmAttempts: usage.attempts,
      llmCostUsd: usage.costUsd,
      llmAttemptsWithoutUsage: usage.attemptsWithoutUsage,
      llmPromptTokens: usage.promptTokens,
      llmCompletionTokens: usage.completionTokens,
      llmCachedPromptTokens: usage.cachedPromptTokens,
      llmBlockedByCircuit: usage.blockedByCircuit,
      llmOutcomeCounts: usage.attemptsByOutcome,
      llmStageOutcomeCounts: usage.attemptsByStageOutcome,
      llmProviderCounts: usage.providerCounts,
      llmErrorTypeCounts: usage.errorTypeCounts,
    };
  }
  const startedAt = now();

  // Counters live outside the try so the catch can record how far the run
  // actually got, rather than writing zeroes over a batch that filtered 200
  // postings and died on the 30th.
  let filteredCount = 0;
  let scoredCount = 0;
  /**
   * How many postings the international budget (ADR-068) held back this run.
   *
   * Subtracted below, because `filteredCount` is `ranked.length` — everything
   * that passed the pre-filter, deliberately including what the budget then
   * deferred (see its own comment). Without this term, a perfectly healthy
   * run that deferred anything at all reported
   * `not_attempted_after_run_failure: <deferred>` on a `success` row: a
   * failure counter, on a run that did not fail, for postings that were
   * deliberately postponed and already have their own `deferred`
   * posting_event naming `international_budget_exhausted`.
   *
   * Latent so far, not observed: `maxInternationalPerRun` has never actually
   * bitten on production (zero `deferred` events on record as of
   * 2026-08-29), which is why every historical run's arithmetic still comes
   * out to zero. It would have fired the first time a foreign posting
   * arrived.
   */
  let deferredCount = 0;
  let batchFatalReason: string | undefined;
  let cancelRequested = false;
  const scoreFailureCounts: Record<string, number> = {};

  function finalScoreFailureCounts(): Readonly<Record<string, number>> {
    const counts = { ...scoreFailureCounts };
    const recordedFailures = Object.values(counts).reduce(
      (sum, count) => sum + count,
      0,
    );
    const notAttempted =
      filteredCount - deferredCount - scoredCount - recordedFailures;
    if (notAttempted > 0) {
      counts.not_attempted_after_run_failure = notAttempted;
    }
    // Recorded under its own name rather than left out of the map entirely.
    //
    // ADR-068's budget is not a failure, and labelling it
    // `not_attempted_after_run_failure` was wrong — that is what the previous
    // change corrected by subtracting it above. But dropping it from the map
    // altogether broke a different invariant that `evaluateDeliveryOutcome`
    // depends on: it computes `missingScores = filteredCount - scoredCount`
    // (which still includes deferrals) and only trusts this breakdown when
    // the two reconcile, falling back to `{ unclassified: N }` otherwise. So
    // a healthy run that deferred anything reported "N postings were left
    // without a score (unclassified=N)" — the operator told there is
    // something to investigate, and given no name for it.
    //
    // Naming it keeps the arithmetic reconciling *and* tells the truth: those
    // postings genuinely were left unscored this run, for a reason the
    // operator should see, and each already carries its own `deferred`
    // posting_event saying `international_budget_exhausted`.
    if (deferredCount > 0) {
      counts.deferred_international_budget = deferredCount;
    }
    return counts;
  }

  // Every exit from here on must close the run row. It did not before: when
  // `scorer.score` threw (2026-08-16, a prompt template missing from the
  // container image), the row was left with `finishedAt: null` forever, which
  // `/health` reads as "still running" and `findLatestFinished` skips
  // entirely — so a hard failure was indistinguishable from a long batch, and
  // `lastSuccessfulRun` kept pointing at the previous day. The throw is
  // re-raised after bookkeeping: alerting is the caller's job, this only
  // makes sure the row tells the truth first.
  try {
    return await deliver();
  } catch (cause) {
    // docs/audit PR-004: whatever this run claimed but never got to notify
    // must not stay claimed past this run's own lifetime, or it becomes
    // unclaimable (and therefore unscoreable) until DEFAULT_STALE_CLAIM_MS
    // elapses for no reason -- the claim's job ends when this run does.
    postingsRepo.releaseUnresolvedClaims(runId);
    runsRepo.finish(runId, now(), "failed", {
      filteredCount,
      scoredCount,
      deliveredCount: 0,
      scoreFailureCounts: finalScoreFailureCounts(),
      failureReason: failureMessage(cause),
      ...usageCounts(),
    });
    throw cause;
  }

  async function deliver(): Promise<DeliverOutcome> {
    // The dedup barrier (AC-005, see the constructor doc comment above),
    // now atomic with the scoring-candidate claim (docs/audit PR-004) — run
    // before `findRunsSince("dedup", since)` below is computed, so this
    // run's own duplicate count is folded into the summary the same way a
    // scheduled dedup's would be, not double-counted or missed.
    const { claimed } = executeDedupAndClaim(
      db,
      dedupConfig,
      runId,
      now,
      triggeredBy,
    );

    const lastDelivery = runsRepo.findLatestFinished(
      "scoreAndDeliver",
      "success",
    );
    const since = lastDelivery?.finishedAt ?? null;
    const collectRuns = runsRepo.findRunsSince("collect", since);
    const dedupRuns = runsRepo.findRunsSince("dedup", since);

    const collected = collectRuns.reduce((sum, r) => sum + r.collectedCount, 0);
    const newCount = collectRuns.reduce((sum, r) => sum + r.newCount, 0);
    const duplicateCount = dedupRuns.reduce(
      (sum, r) => sum + r.duplicateCount,
      0,
    );
    const deduplicated = Math.max(0, newCount - duplicateCount);
    // Real per-source breakdown (docs/11-known-issues.md B2) — each collect
    // run now records which source(s) actually failed it, so this is a
    // union over the window rather than a guess.
    const failedSources = [
      ...new Set(collectRuns.flatMap((r) => parseFailedSources(r))),
    ];
    // Was already persisted per collect run (internal collector caps via
    // `CollectionResult.truncated`, external caps via the `truncated` flag
    // `executeIngestExternal` now accepts) but never read back into
    // anything an operator actually sees before this (docs/audit PR-015).
    const truncatedSources = [
      ...new Set(collectRuns.flatMap((r) => parseTruncatedSources(r))),
    ];

    const profileKeywords = deriveProfileKeywords(profile);
    const profileHash = hashProfile(profile, startedAt);
    const criteriaHash = hashCriteria(criteria);

    // Every candidate gets a recorded prefilter decision under the active
    // criteriaHash, deduplicated on `(fingerprint, reason)` so unchanged
    // rejections are not re-inserted for the entire unnotified corpus on every
    // delivery run while any new criteriaHash or changed reason is still logged.
    const recordedPrefilterRejections =
      postingEventsRepo.findRecordedPrefilterRejections(criteriaHash);
    const filtered: Posting[] = [];
    for (const posting of claimed) {
      const result = applyPreFilter(
        posting,
        criteria,
        profileKeywords,
        startedAt,
      );
      if (result.passed) {
        postingEventsRepo.record({
          runId,
          fingerprint: posting.fingerprint,
          source: posting.source,
          sourceId: posting.sourceId,
          stage: "prefilter",
          outcome: "passed",
          reason: result.reason,
          criteriaHash,
          metadata: {
            tracks: result.tracks,
            anomalies: result.anomalies,
          },
          occurredAt: startedAt,
        });
        filtered.push(posting);
      } else {
        const rejectionKey = `${posting.fingerprint}\0${result.reason ?? ""}`;
        if (!recordedPrefilterRejections.has(rejectionKey)) {
          recordedPrefilterRejections.add(rejectionKey);
          postingEventsRepo.record({
            runId,
            fingerprint: posting.fingerprint,
            source: posting.source,
            sourceId: posting.sourceId,
            stage: "prefilter",
            outcome: "rejected",
            reason: result.reason,
            criteriaHash,
            metadata: {
              tracks: result.tracks,
              anomalies: result.anomalies,
            },
            occurredAt: startedAt,
          });
        }
      }
    }

    // ADR-068: national postings are scored without a cap and go first;
    // international ones are capped.
    //
    // The asymmetry is the point, not a simplification. A national posting
    // is eligible by construction and has a measured 21.4% delivery rate. An
    // international one has to be *evaluated* to discover whether it can be
    // taken from Brazil at all — a residency or visa requirement becomes a
    // `blocking` requirement in Stage A and caps the score at
    // `blockingCapScore` — and that discovery costs a model call whether the
    // answer is yes or no. So the budget bounds the guesses, never the
    // certainties.
    //
    // Ranking runs before partitioning so both buckets are ordered by the
    // same rule, and ordering matters even where nothing is capped: if the
    // run ends early (a provider outage, a cancel), what the budget already
    // bought was spent on the freshest, best-matched postings rather than on
    // whatever order SQLite happened to return.
    // `startedAt`, the same clock `applyPreFilter` was just given: both read
    // `stillListedWithinHours` against "now", and a run whose two halves
    // disagreed about when now is could rescue a posting from the age rule
    // and then rank it as though it were stale.
    const ranked = rankForScoring(filtered, criteria, startedAt);
    const { national, international } = partitionByOrigin(ranked, criteria);
    const internationalBudget = criteria.maxInternationalPerRun;
    const admittedInternational =
      internationalBudget === null
        ? international
        : international.slice(0, internationalBudget);
    const deferredInternational =
      internationalBudget === null
        ? []
        : international.slice(internationalBudget);

    deferredCount = deferredInternational.length;
    for (const posting of deferredInternational) {
      // Recorded, not silently dropped. A deferred posting keeps its
      // `notifiedAt` null and has its claim released with every other
      // unresolved one, so it returns to the pool next run -- but without an
      // event, "why did this never reach me" would be unanswerable from the
      // database, which is exactly what B20 cost a day of investigation.
      postingEventsRepo.record({
        runId,
        fingerprint: posting.fingerprint,
        source: posting.source,
        sourceId: posting.sourceId,
        stage: "prefilter",
        outcome: "deferred",
        reason: "international_budget_exhausted",
        criteriaHash,
        occurredAt: startedAt,
      });
    }

    const admitted = [...national, ...admittedInternational];
    // How many passed the PRE-FILTER — deliberately not how many this run
    // went on to score. `runs.filtered_count` and the digest's own "Após
    // pré-filtro" line have always meant the former, and the international
    // budget is a later, separate decision: counting post-budget here would
    // make that label quietly untrue the day the cap first bites, and would
    // silently redefine a column every past row already uses one way.
    //
    // What the budget deferred is not lost from the record — it is one
    // `deferred` posting_event per posting, which is what makes the gap
    // between this number and `scored_count` explainable rather than
    // mysterious.
    filteredCount = ranked.length;

    const scoredEntries: ScoredPosting[] = [];
    const periodBlockedEntries: PeriodBlockedEntry[] = [];
    for (const posting of admitted) {
      // docs/11-known-issues.md C1: checked once per posting, the same
      // checkpoint granularity `batchFatalReason` below already uses --
      // never mid-Stage-A/B call, which is already a single bounded
      // request/retry cycle with its own timeout, not something worth
      // teaching to abort partway through. A cancel request seen here stops
      // the batch exactly like a permanent provider failure does: whatever
      // scored before this point is kept and delivered, nothing already
      // spent is thrown away, and every posting from here on is simply
      // never reached this run -- unclaimed and unnotified, reconsidered in
      // full next run.
      if (cancelRequested === false && isCancelRequested()) {
        cancelRequested = true;
        break;
      }
      // docs/audit PR-002: a posting that has already failed
      // `maxScoreFailures` times in a row does not get another model call --
      // it has had its fair chance at a transient issue resolving itself,
      // and spending another attempt on what is, by this point, very likely
      // a permanently malformed description is exactly the unbounded-retry
      // cost the finding warned against.
      if (
        postingsRepo.getScoreFailureCount(posting.fingerprint) >=
        maxScoreFailures
      ) {
        scoreFailureCounts.max_retries_exceeded =
          (scoreFailureCounts.max_retries_exceeded ?? 0) + 1;
        const scoredAt = now();
        postingEventsRepo.record({
          runId,
          fingerprint: posting.fingerprint,
          source: posting.source,
          sourceId: posting.sourceId,
          stage: "score",
          outcome: "failed",
          reason: "max_retries_exceeded",
          occurredAt: scoredAt,
        });
        scoredEntries.push({
          posting,
          outcome: {
            ...scoreFailureOutcome("max_retries_exceeded"),
            ...EMPTY_RECOMMENDATION,
          },
        });
        continue;
      }

      const result = await scorer.score(posting, profileHash, startedAt);
      const scoredAt = now();
      postingEventsRepo.record({
        runId,
        fingerprint: posting.fingerprint,
        source: posting.source,
        sourceId: posting.sourceId,
        stage: "score",
        outcome: result.ok ? result.verdict : "failed",
        reason: result.ok ? null : result.reason,
        metadata: {
          profileHash,
          criteriaHash,
          promptVersions: {
            stageA: STAGE_A_PROMPT_VERSION,
            stageB: STAGE_B_PROMPT_VERSION,
          },
          model: process.env.LLM_MODEL ?? "stub",
          ...(result.ok
            ? {
                inputTruncated: result.inputTruncated,
                stageACacheHit: result.stageACacheHit,
                stageBCacheHit: result.stageBCacheHit,
                evidenceRejectedCount: result.evidenceRejectedCount,
              }
            : {
                attempts: result.attempts,
                batchFatal: result.permanent,
                diagnostic: result.diagnostic,
              }),
        },
        occurredAt: scoredAt,
      });
      if (result.ok) {
        // A posting that failed before and now scores cleanly should not
        // carry a stale near-ceiling count into whatever reads it next.
        postingsRepo.clearScoreFailures(posting.fingerprint);
        // A period gate (period-gate.ts) means this posting is not a
        // rejection, just not reachable *yet* — routed to its own digest
        // section (CLAUDE.md §9) instead of scoredEntries, so it never
        // shows up as `discard`/`review` at all.
        if (result.periodGate) {
          periodBlockedEntries.push({
            posting,
            opensAtLabel: result.periodGate.opensAtLabel,
          });
        } else {
          scoredEntries.push({ posting, outcome: result });
        }
        scoredCount += 1;
      } else {
        scoreFailureCounts[result.reason] =
          (scoreFailureCounts[result.reason] ?? 0) + 1;
        // ADR-006 / docs/audit AC-009: a posting that fails scoring is not
        // discarded -- it carries the failure reason into the digest's
        // review section instead of silently vanishing. Deliberately not
        // counted in scoredCount, which evaluateDeliveryOutcome's
        // scoreFailureRateThreshold alert reads as "successfully scored";
        // this posting was not.
        postingsRepo.recordScoreFailure(posting.fingerprint, scoredAt);
        scoredEntries.push({
          posting,
          outcome: {
            ...scoreFailureOutcome(result.reason),
            ...EMPTY_RECOMMENDATION,
          },
        });
        // docs/audit PR-007: a permanent OpenRouter transport failure (a
        // revoked API key, an unsupported model) is a fact about this
        // run's configuration, not about this one posting -- every
        // remaining posting in `filtered` would fail for the identical
        // reason. Stopping here turns what used to be one doomed request
        // per remaining posting into exactly one. Postings not yet reached
        // are simply never scored this run; they stay unnotified and are
        // reconsidered in full next run once the config problem is fixed.
        if (result.permanent) {
          batchFatalReason = `Scoring stopped after a run-wide permanent provider failure (${result.reason})`;
          break;
        }
      }
    }

    // ADR-078. One corpus pass for the whole digest, not one per posting:
    // `executePersonalGapAnalysis` aggregates the operator's history once,
    // and `recurringGapsFor` is then a pure lookup per entry. Wrapped
    // because a digest that reaches the phone matters more than the extra
    // line on it — the gap analysis reads the same corpus the scoring loop
    // just wrote to, and a failure here must not cost the operator a
    // delivery that is otherwise ready to send.
    let gapHistory: readonly GapAnalysisEntry[] = [];
    if (taxonomy) {
      try {
        gapHistory = executePersonalGapAnalysis(
          db,
          criteria,
          profile,
          taxonomy,
          { scope: "discarded" },
          now,
        ).gaps;
      } catch (cause) {
        // `console` rather than a Logger because this module has neither —
        // it is shared by the CLI, the scheduler and the API, and stderr is
        // the one sink all three already surface (container logs on Atlas).
        // Swallowing this silently would be worse: the line would simply
        // stop appearing, with nothing anywhere saying why.
        console.warn(
          `deliver (run ${runId}): recurring-gap history unavailable, digest will omit it: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }

    const withRecurringGaps = scoredEntries.map((entry) => ({
      ...entry,
      recurringGaps: recurringGapsFor(
        entry.outcome.criticalGaps,
        gapHistory,
        taxonomy ?? { skills: [] },
      ),
    }));

    const digest = composeDigest({
      runId,
      generatedAt: startedAt,
      scored: withRecurringGaps,
      periodBlocked: periodBlockedEntries,
      summary: {
        collected,
        deduplicated,
        filtered: filteredCount,
        scored: scoredCount,
        failedSources,
        truncatedSources,
      },
    });

    const notifyResult = await notifier.notify(digest);

    if (!notifyResult.ok) {
      // docs/audit PR-004: nothing was notified on this path -- every
      // claim this run holds must go back to the pool for the next run.
      postingsRepo.releaseUnresolvedClaims(runId);
      runsRepo.finish(runId, now(), "failed", {
        filteredCount,
        scoredCount,
        deliveredCount: 0,
        scoreFailureCounts: finalScoreFailureCounts(),
        // The exact row docs/11 B20 was written about: this run failed at
        // delivery, with the reason already in hand and returned to the
        // caller below, while the stored row said only `failed`.
        failureReason: notifyResult.error.message,
        ...usageCounts(),
      });
      return {
        runId,
        filtered: filteredCount,
        scored: scoredCount,
        delivered: 0,
        error: notifyResult.error.message,
      };
    }

    const deliveredAt = now();
    // `unreachable` counts as sent (ADR-077): the operator *saw* it, and
    // unlike a period gate — which clears on a known date, so ADR-053
    // deliberately leaves those unnotified to resurface — a posting with no
    // link will never acquire one. Re-showing it every night would be pure
    // noise.
    const sent = [
      ...digest.recommended,
      ...digest.review,
      ...digest.unreachable,
    ];
    const notifiedFingerprints: string[] = [];
    for (const entry of sent) {
      // docs/audit PR-002: a *recoverable* scoring failure (any
      // scoreFailureReason short of max_retries_exceeded) is reported in
      // this digest, but deliberately left unnotified -- notifiedAt marks
      // "this vacancy was evaluated", not "a message about it was sent",
      // and a failure was never evaluated. Leaving it null is what keeps
      // the posting in findUnnotified's pool for another attempt next run.
      // Every other entry (a real apply/review verdict, or a failure that
      // has already exhausted maxScoreFailures) is marked normally.
      const failureReason = entry.outcome.scoreFailureReason;
      const isRecoverableFailure =
        failureReason != null && failureReason !== "max_retries_exceeded";
      if (!isRecoverableFailure) {
        notifiedFingerprints.push(entry.posting.fingerprint);
      }
      postingEventsRepo.record({
        runId,
        fingerprint: entry.posting.fingerprint,
        source: entry.posting.source,
        sourceId: entry.posting.sourceId,
        stage: "delivery",
        outcome: "delivered",
        occurredAt: deliveredAt,
      });
    }
    postingsRepo.markNotifiedMany(notifiedFingerprints, deliveredAt);

    // docs/audit PR-004: releases the claim on every posting this run
    // pulled in but did not end up notifying -- a prefilter reject, a
    // discard verdict, a recoverable scoring failure (ADR-038), or a
    // posting never reached because a permanent transport failure stopped
    // the batch early (ADR-039). Anything actually notified above is a
    // no-op here (the `notifiedAt IS NULL` guard in `releaseUnresolvedClaims`
    // excludes it), so this is safe to call unconditionally.
    postingsRepo.releaseUnresolvedClaims(runId);

    runsRepo.finish(
      runId,
      deliveredAt,
      // Priority order matters: a cancel request is checked first because
      // it can only ever be observed on an otherwise-healthy iteration
      // (the check above runs before any scoring attempt), so the two
      // conditions are mutually exclusive within one run in practice --
      // this ordering just documents that "cancelled" wins if that were
      // ever not true.
      cancelRequested ? "cancelled" : batchFatalReason ? "failed" : "success",
      {
        filteredCount,
        scoredCount,
        deliveredCount: sent.length,
        scoreFailureCounts: finalScoreFailureCounts(),
        // Only on the `failed` branch: a cancelled or successful run has no
        // failure to name, and writing one would make `failure_reason`
        // ambiguous rather than informative.
        ...(!cancelRequested && batchFatalReason
          ? { failureReason: batchFatalReason }
          : {}),
        ...usageCounts(),
      },
    );

    return {
      runId,
      filtered: filteredCount,
      scored: scoredCount,
      delivered: sent.length,
      ...(batchFatalReason ? { error: batchFatalReason } : {}),
      ...(cancelRequested ? { cancelled: true } : {}),
    };
  }
}

export interface StudyPlanOutcome {
  readonly corpusSize: number;
  readonly extractedCount: number;
  readonly highCompatibilityCount: number;
  readonly gapCount: number;
  readonly delivered: boolean;
  readonly error?: string;
}

/**
 * The testable core of `studyplan` (M10): assemble the corpus via
 * `MarketRepository`, compose the ranked plan, render it in pt-BR, send it
 * — "delivered to Telegram on request" (docs/10-milestones.md), not on the
 * nightly cron, so this has no `RunsRepository` row of its own the way
 * `collect`/`dedup`/`scoreAndDeliver` do: it reads the corpus, it never
 * mutates it, and there is nothing here for a missed-run alert to watch.
 */
export async function executeStudyPlan(
  db: Db,
  criteria: Criteria,
  profile: Profile,
  taxonomy: Taxonomy,
  notifier: TextNotifier,
  now: () => Date = () => new Date(),
  /** docs/audit PR-017 — which model's cached extractions/matches to read.
   * Defaults to the same env var `build-scorer.ts` reads for the real
   * scorer, so a studyplan run reads exactly what last night's
   * `scoreAndDeliver` run (under the same `LLM_MODEL`) actually wrote,
   * without this function needing to construct a scorer itself just to
   * learn its model string. */
  model: string = process.env.LLM_MODEL ?? "unknown",
): Promise<StudyPlanOutcome> {
  const profileHash = hashProfile(profile, now());
  const entries = new MarketRepository(db, criteria).loadCorpus(
    profileHash,
    model,
  );
  const plan = composeStudyPlan(entries, profile, taxonomy, now());
  const text = renderStudyPlanText(plan);

  const notifyResult = await notifier.sendText(text);

  return {
    corpusSize: plan.corpusSize,
    extractedCount: plan.extractedCount,
    highCompatibilityCount: plan.highCompatibilityCount,
    gapCount: plan.gaps.length,
    delivered: notifyResult.ok,
    ...(notifyResult.ok ? {} : { error: notifyResult.error.message }),
  };
}

export interface PersonalGapAnalysisParams {
  readonly scope: PersonalGapScope;
  /** Narrows to postings resolving to this track (`resolveScoringTracks`,
   * the same function `ApiScorer`/`executeListPostings` use) before
   * computing gaps — never a filter on the resulting skill list itself.
   * Omitted: every track. */
  readonly track?: ProfileTrack | undefined;
}

export interface PersonalGapAnalysisOutcome {
  readonly scope: PersonalGapScope;
  readonly track: ProfileTrack | null;
  readonly scopedPostingCount: number;
  /** Applied postings excluded from the analysis because Stage A/B never
   * produced a usable result for them — `scope: "applied"` only. Reported
   * so a smaller-than-expected `scopedPostingCount` is explainable rather
   * than looking like postings went missing. */
  readonly unanalyzedPostingCount: number;
  readonly gaps: readonly GapAnalysisEntry[];
}

/**
 * ADR-076's personal gap analysis — "based on the postings I applied to
 * (or was discarded from for a real competency gap), what skills am I
 * missing." Read-only, no LLM spend, no delivery: unlike `executeStudyPlan`
 * this never sends anything, it is meant for Hermes to read and discuss
 * with the operator directly (`get_personal_gap_analysis`, `feedback`
 * principal, ADR-076).
 *
 * Reuses every piece M10 already built: `MarketRepository.loadCorpus` for
 * the corpus, `selectPersonalGapScope` for which postings count as "in
 * scope" for the chosen `scope`, and `gapAnalysis` itself unchanged — the
 * same function `composeStudyPlan` calls for the market-wide case, just
 * fed a different, personally-scoped `entries` array.
 */
export function executePersonalGapAnalysis(
  db: Db,
  criteria: Criteria,
  profile: Profile,
  taxonomy: Taxonomy,
  params: PersonalGapAnalysisParams,
  now: () => Date = () => new Date(),
  model: string = process.env.LLM_MODEL ?? "unknown",
): PersonalGapAnalysisOutcome {
  const profileHash = hashProfile(profile, now());
  // The academic context is what lets Stage C mark a posting blocked only
  // by a not-yet-reached period (ADR-053) — without it `periodGate` is
  // null everywhere and the "discarded" scope cannot tell "I lack a skill"
  // from "I am in period 2 and they want period 4". Purely additive:
  // `periodGate` is computed after score/verdict and feeds neither.
  const entries = new MarketRepository(db, criteria).loadCorpus(
    profileHash,
    model,
    { courseStart: profile.courseStart, today: now() },
  );
  const scoped = selectPersonalGapScope(entries, params.scope);
  const trackFiltered =
    params.track === undefined
      ? scoped
      : scoped.filter((entry) =>
          resolveScoringTracks(
            classifyTrack(
              entry.posting.title,
              criteria.tracks,
              criteria.trackExclusions,
            ),
            entry.requirements,
            criteria,
          ).includes(params.track!),
        );

  return {
    scope: params.scope,
    track: params.track ?? null,
    scopedPostingCount: trackFiltered.length,
    unanalyzedPostingCount:
      params.scope === "applied" ? unanalyzedAppliedEntries(entries).length : 0,
    gaps: gapAnalysis(trackFiltered, profile, taxonomy),
  };
}

const DEFAULT_LIST_POSTINGS_LIMIT = 50;
const MAX_LIST_POSTINGS_LIMIT = 200;

export interface ListPostingsParams {
  // `| undefined` explicit, not just `?:` — the MCP tool handler passes a
  // Zod-parsed object straight through (same `exactOptionalPropertyTypes`
  // reasoning as `CollectParams` above).
  readonly verdict?: Verdict | undefined;
  /** Filters on the manual "applied" bookmark (ADR-072) — the one M9 has no
   * other way to query, which is the actual reason this tool exists. */
  readonly applied?: boolean | undefined;
  readonly track?: string | undefined;
  /** Only postings first seen within the last N days. Omitted: no floor. */
  readonly sinceDays?: number | undefined;
  readonly limit?: number | undefined;
}

export interface ListedPosting {
  readonly fingerprint: string;
  readonly company: string;
  readonly title: string;
  readonly location: string | null;
  readonly workMode: string;
  readonly source: string;
  readonly sourceUrl: string | null;
  readonly publishedAt: string | null;
  readonly firstSeenAt: string;
  readonly tracks: readonly string[];
  readonly verdict: Verdict | null;
  readonly score: number | null;
  readonly applied: boolean;
  readonly appliedAt: string | null;
}

export interface ListPostingsOutcome {
  readonly total: number;
  readonly postings: readonly ListedPosting[];
}

/**
 * The testable core of `list_postings` (Hermes-facing, added so a real
 * consumer can pull the corpus for its own analysis rather than only
 * trigger stages) — same "read the corpus, mutate nothing" shape as
 * `executeStudyPlan`, reusing the exact `MarketRepository.loadCorpus`
 * assembly M10 already built rather than a second implementation of
 * "how do I read a scored posting."
 *
 * Filtering and sorting happen in memory, not in SQL — `loadCorpus` already
 * reads the whole active corpus for the market/study-plan paths, and
 * `docs/11-known-issues.md`'s own supply measurements put the real corpus in
 * the low thousands, not a range that needs a second, SQL-side query path.
 *
 * **Discarded postings are excluded here**, which `loadCorpus` does not do
 * on its own: it is built on `findActive`, which keeps discards because
 * dedup and M10's aggregates both need them. This is a shortlist read by a
 * human through Hermes, and `discard_posting` promises the posting is
 * "never surfaced again" — honouring that is this function's job, not
 * `loadCorpus`'s.
 *
 * Tracks come from `resolveScoringTracks`, the same function `ApiScorer`
 * uses, rather than a bare `classifyTrack(title)`. The two agree today only
 * because `rejectUnknownTrack: true` means nothing title-unclassifiable ever
 * reaches the scorer; sharing the function means they keep agreeing if that
 * flag is ever flipped, instead of this endpoint silently reporting a
 * different score than the digest for the same posting.
 */
export function executeListPostings(
  db: Db,
  criteria: Criteria,
  profile: Profile,
  params: ListPostingsParams,
  now: () => Date = () => new Date(),
  model: string = process.env.LLM_MODEL ?? "unknown",
): ListPostingsOutcome {
  const profileHash = hashProfile(profile, now());
  const entries = new MarketRepository(db, criteria).loadCorpus(
    profileHash,
    model,
  );
  const postingsRepo = new PostingsRepository(db);
  const appliedAtByFingerprint = postingsRepo.findAppliedAtMap();
  const discardedFingerprints = postingsRepo.findDiscardedFingerprints();
  const scoringConfig = buildScoringConfig(criteria);
  const sinceMs =
    params.sinceDays !== undefined
      ? now().getTime() - params.sinceDays * 24 * 60 * 60 * 1000
      : null;

  const listed = entries
    .filter((entry) => !discardedFingerprints.has(entry.posting.fingerprint))
    .map((entry): ListedPosting => {
      const tracks = resolveScoringTracks(
        classifyTrack(
          entry.posting.title,
          criteria.tracks,
          criteria.trackExclusions,
        ),
        entry.requirements,
        criteria,
      );
      const score = entry.matches
        ? computeScore(entry.matches, tracks, scoringConfig).score
        : null;
      const appliedAt =
        appliedAtByFingerprint.get(entry.posting.fingerprint) ?? null;
      return {
        fingerprint: entry.posting.fingerprint,
        company: entry.posting.company,
        title: entry.posting.title,
        location:
          entry.posting.location.kind === "known"
            ? entry.posting.location.city
            : null,
        workMode: entry.posting.workMode,
        source: entry.posting.source,
        sourceUrl: entry.posting.sourceUrl,
        publishedAt: entry.posting.publishedAt?.toISOString() ?? null,
        firstSeenAt: entry.posting.firstSeenAt.toISOString(),
        tracks,
        verdict: entry.verdict,
        score,
        applied: appliedAt !== null,
        appliedAt: appliedAt?.toISOString() ?? null,
      };
    })
    .filter(
      (entry) =>
        params.verdict === undefined || entry.verdict === params.verdict,
    )
    .filter(
      (entry) =>
        params.applied === undefined || entry.applied === params.applied,
    )
    .filter(
      (entry) =>
        params.track === undefined || entry.tracks.includes(params.track),
    )
    .filter(
      (entry) =>
        sinceMs === null || new Date(entry.firstSeenAt).getTime() >= sinceMs,
    )
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  const limit = Math.min(
    params.limit ?? DEFAULT_LIST_POSTINGS_LIMIT,
    MAX_LIST_POSTINGS_LIMIT,
  );

  return { total: listed.length, postings: listed.slice(0, limit) };
}

function openDatabase(): Db {
  const databasePath = process.env.DATABASE_PATH ?? "./data/argos.db";
  const db = createDatabase(databasePath);
  runMigrations(db);
  return db;
}

async function collectCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      "job-name": { type: "string" },
      city: { type: "string" },
      "max-results": { type: "string" },
      "since-days": { type: "string" },
    },
  });

  const adHoc = {
    jobName: values["job-name"],
    city: values.city,
    maxResults: values["max-results"]
      ? Number(values["max-results"])
      : undefined,
  };

  // No flags means "run the configured cycle" — the same queries the cron
  // issues (`config/criteria.yaml`, `collection.queries`), so a manual run
  // and a scheduled one exercise the identical path. Any flag makes it a
  // deliberate one-off that overrides the configuration.
  const criteria = loadCriteria(
    process.env.CRITERIA_PATH ?? "./config/criteria.yaml",
  );
  const isAdHoc = Object.values(adHoc).some((value) => value !== undefined);
  const queries = isAdHoc ? [adHoc] : criteria.collection.queries;

  /**
   * `--since-days` widens the recency window for one manual run. It exists
   * for a specific, real situation: adding a query term to
   * `collection.queries` does **not** backfill, because everything the new
   * term finds was published before the one-day window (ADR-019). Without
   * this the only way to pick those up is to wait for them to be reposted.
   * Deliberately manual — the scheduled cycle always uses the configured
   * window.
   */
  const sinceDays = values["since-days"]
    ? Number(values["since-days"])
    : undefined;
  if (
    sinceDays !== undefined &&
    (!Number.isFinite(sinceDays) || sinceDays <= 0)
  ) {
    console.error("collect: --since-days must be a positive number");
    process.exitCode = 1;
    return;
  }
  const recency =
    sinceDays === undefined
      ? criteria.collection
      : { recencyDays: sinceDays, backfillDays: sinceDays };

  const outcome = await executeCollect(
    openDatabase(),
    collectorFor,
    queries,
    () => new Date(),
    criteria.collection.queryIntervalMs,
    recency,
  );

  if (outcome.error) {
    console.error(`collect (run ${outcome.runId}) failed: ${outcome.error}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `collect (run ${outcome.runId}): ${outcome.collected} collected, ` +
      `${outcome.normalized} normalized, ${outcome.tooOld} outside the recency window, ` +
      (outcome.unnormalizable > 0
        ? `${outcome.unnormalizable} with no normalizer, `
        : "") +
      `${outcome.isNew} new, ${outcome.alreadySeen} already seen`,
  );
}

function dedupCommand(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      "similarity-threshold": { type: "string" },
      "window-days": { type: "string" },
      reset: { type: "boolean" },
    },
  });

  const db = openDatabase();
  // `--reset` clears existing flags first, so a corrected pass can re-decide
  // every posting. Needed because markDuplicate only ever sets: fixing the
  // rule does not un-flag what the old rule got wrong.
  if (values.reset) {
    const cleared = new PostingsRepository(db).clearDuplicateFlags();
    console.log(`dedup --reset: cleared ${cleared} existing duplicate flags`);
  }

  const outcome = executeDedup(db, {
    similarityThreshold: values["similarity-threshold"]
      ? Number(values["similarity-threshold"])
      : DEFAULT_DEDUP_CONFIG.similarityThreshold,
    windowDays: values["window-days"]
      ? Number(values["window-days"])
      : DEFAULT_DEDUP_CONFIG.windowDays,
  });

  console.log(
    `dedup (run ${outcome.runId}): scanned ${outcome.scanned}, ` +
      `${outcome.shadowCandidateCount} shadow candidate(s) logged (docs/audit PR-006 — ` +
      `none merged automatically; inspect posting_events or use "restore-duplicate" ` +
      `to reverse a legacy flag), ${outcome.comparisonTruncatedCount} posting(s) hit the comparison bound`,
  );
}

async function deliverCommand(): Promise<void> {
  const criteria = loadCriteria(
    process.env.CRITERIA_PATH ?? "./config/criteria.yaml",
  );
  const profile = loadProfile(
    process.env.PROFILE_PATH ?? "./config/profile.yaml",
  );

  const db = openDatabase();
  const built = buildScorer(db, criteria, profile);
  if (!built.ok) {
    console.error(`deliver: ${built.error}`);
    process.exitCode = 1;
    return;
  }
  const { scorer, getUsage } = built;

  const notifier = new TelegramNotifier(loadTelegramConfig(), fetch, {
    deliveryStore: new DeliveryOperationsRepository(db),
  });

  const outcome = await executeDeliver(
    db,
    scorer,
    notifier,
    criteria,
    profile,
    getUsage,
  );

  if (outcome.error) {
    console.error(`deliver (run ${outcome.runId}) failed: ${outcome.error}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `deliver (run ${outcome.runId}): ${outcome.filtered} passed the pre-filter, ` +
      `${outcome.scored} scored, ${outcome.delivered} delivered`,
  );
}

async function studyPlanCommand(): Promise<void> {
  const criteria = loadCriteria(
    process.env.CRITERIA_PATH ?? "./config/criteria.yaml",
  );
  const profile = loadProfile(
    process.env.PROFILE_PATH ?? "./config/profile.yaml",
  );
  const taxonomy = loadTaxonomy(
    process.env.TAXONOMY_PATH ?? "./config/taxonomy.yaml",
  );

  const db = openDatabase();
  const notifier = new TelegramNotifier(loadTelegramConfig());

  const outcome = await executeStudyPlan(
    db,
    criteria,
    profile,
    taxonomy,
    notifier,
  );

  if (outcome.error) {
    console.error(`studyplan failed: ${outcome.error}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `studyplan: ${outcome.corpusSize} postings in corpus, ${outcome.extractedCount} extracted, ` +
      `${outcome.highCompatibilityCount} high-compatibility, ${outcome.gapCount} gaps identified, delivered`,
  );
}

/**
 * Records a human decision — never surfaced again, regardless of a later
 * profile edit or re-scoring — the same core `PostingsRepository.discard`
 * `PostingsService` (M9's REST/MCP surface) calls, so the CLI and Hermes
 * can never implement "discard this posting" two different ways.
 */
function discardCommand(args: string[]): void {
  const { positionals, values } = parseArgs({
    args,
    options: { reason: { type: "string" } },
    allowPositionals: true,
  });

  const fingerprint = positionals[0];
  if (!fingerprint) {
    console.error("Usage: argos discard <fingerprint> [--reason <text>]");
    process.exitCode = 1;
    return;
  }

  const db = openDatabase();
  const found = new PostingsRepository(db).discard(
    fingerprint,
    new Date(),
    values.reason ?? null,
  );

  if (!found) {
    console.error(`discard: no posting with fingerprint ${fingerprint}`);
    process.exitCode = 1;
    return;
  }

  console.log(`discard: ${fingerprint} will never be surfaced again`);
}

/**
 * Reverses a duplicate flag on one specific posting (docs/audit PR-006) —
 * the scoped counterpart `restoreDuplicate` gives shadow mode, next to
 * `dedup --reset`'s blunt "clear everything." Exists mainly for flags a
 * pre-shadow-mode `dedup` run already set: shadow mode itself never calls
 * `markDuplicate`, so nothing new needs this going forward, but a legacy
 * flag is still a real posting silently withheld from every later stage
 * until it is undone.
 */
function restoreDuplicateCommand(args: string[]): void {
  const { positionals } = parseArgs({ args, allowPositionals: true });

  const fingerprint = positionals[0];
  if (!fingerprint) {
    console.error("Usage: argos restore-duplicate <fingerprint>");
    process.exitCode = 1;
    return;
  }

  const db = openDatabase();
  const restored = new PostingsRepository(db).restoreDuplicate(fingerprint);

  if (!restored) {
    console.error(
      `restore-duplicate: ${fingerprint} was not flagged as a duplicate`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(`restore-duplicate: ${fingerprint} is active again`);
}

/**
 * The "a human who sees the failure reason can re-run scoring manually"
 * path ADR-006 promised but never built until now (docs/audit PR-024) —
 * SECURITY.md-adjacent documentation drift the audit flagged: a stated
 * guarantee with no supported operation behind it. Thin over
 * `PostingsRepository.rescore`, same shape as `discard`/`restore-duplicate`.
 */
function rescoreCommand(args: string[]): void {
  const { positionals } = parseArgs({ args, allowPositionals: true });

  const fingerprint = positionals[0];
  if (!fingerprint) {
    console.error("Usage: argos rescore <fingerprint>");
    process.exitCode = 1;
    return;
  }

  const db = openDatabase();
  const rescored = new PostingsRepository(db).rescore(fingerprint);

  if (!rescored) {
    console.error(
      `rescore: ${fingerprint} does not exist, or its last scoring attempt did not fail`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `rescore: ${fingerprint} is eligible for the next deliver run again`,
  );
}

function reconcileDeliveryCommand(args: string[]): void {
  const { positionals, values } = parseArgs({
    args,
    options: {
      resolution: { type: "string" },
      "message-id": { type: "string" },
    },
    allowPositionals: true,
  });
  const operationId = positionals[0];
  const chunkIndex = Number(positionals[1]);
  const resolution = values.resolution;
  const messageId =
    values["message-id"] === undefined ? null : Number(values["message-id"]);
  if (
    !operationId ||
    !Number.isInteger(chunkIndex) ||
    chunkIndex < 0 ||
    (resolution !== "confirmed" && resolution !== "retry") ||
    (messageId !== null && (!Number.isInteger(messageId) || messageId < 1))
  ) {
    console.error(
      "Usage: argos reconcile-delivery <operation-id> <chunk-index> " +
        "--resolution <confirmed|retry> [--message-id <id>]",
    );
    process.exitCode = 1;
    return;
  }

  try {
    new DeliveryOperationsRepository(openDatabase()).reconcileUncertainChunk(
      operationId,
      chunkIndex,
      resolution,
      new Date(),
      messageId,
    );
    console.log(
      `reconcile-delivery: ${operationId} chunk ${chunkIndex} marked ${resolution}`,
    );
  } catch (cause) {
    console.error(
      `reconcile-delivery: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  switch (command) {
    case "collect":
      await collectCommand(rest);
      break;
    case "dedup":
      dedupCommand(rest);
      break;
    case "deliver":
      await deliverCommand();
      break;
    case "studyplan":
      await studyPlanCommand();
      break;
    case "discard":
      discardCommand(rest);
      break;
    case "restore-duplicate":
      restoreDuplicateCommand(rest);
      break;
    case "rescore":
      rescoreCommand(rest);
      break;
    case "reconcile-delivery":
      reconcileDeliveryCommand(rest);
      break;
    default:
      console.error(
        "Usage: argos <collect|dedup|deliver|studyplan|discard|restore-duplicate|rescore|reconcile-delivery> [options]",
      );
      process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}
