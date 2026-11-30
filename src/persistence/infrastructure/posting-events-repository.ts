import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { Db } from "./db";
import { postingEvents } from "./schema";

export type PostingEventRow = typeof postingEvents.$inferSelect;

export interface PostingEventInput {
  readonly runId: string;
  readonly fingerprint?: string | null;
  readonly source?: string | null;
  readonly sourceId?: string | null;
  readonly stage: string;
  readonly outcome: string;
  readonly reason?: string | null;
  readonly criteriaHash?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly occurredAt: Date;
}

export function parsePostingEventMetadata(
  row: Pick<PostingEventRow, "metadata">,
): Readonly<Record<string, unknown>> | null {
  if (!row.metadata) return null;
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Append-only per-(run, posting, stage) decision log (docs/audit
 * AC-019/AC-027). No `update`/`delete` method exists on purpose — a wrong
 * decision is corrected by a later row from a later run, never by editing
 * history.
 */
export class PostingEventsRepository {
  constructor(private readonly db: Db) {}

  record(event: PostingEventInput): void {
    this.db
      .insert(postingEvents)
      .values({
        id: ulid(),
        runId: event.runId,
        fingerprint: event.fingerprint ?? null,
        source: event.source ?? null,
        sourceId: event.sourceId ?? null,
        stage: event.stage,
        outcome: event.outcome,
        reason: event.reason ?? null,
        criteriaHash: event.criteriaHash ?? null,
        metadata:
          event.metadata === undefined || event.metadata === null
            ? null
            : JSON.stringify(event.metadata),
        occurredAt: event.occurredAt,
      })
      .run();
  }

  /** Every event this run produced, in whatever order SQLite returns them —
   * callers that need chronological order sort on `occurredAt` themselves. */
  findByRun(runId: string): PostingEventRow[] {
    return this.db
      .select()
      .from(postingEvents)
      .where(eq(postingEvents.runId, runId))
      .all();
  }

  /** A posting's full decision history across every run, most recent
   * first — "why is this posting where it is" answered without touching
   * `postings` itself. */
  findByFingerprint(fingerprint: string): PostingEventRow[] {
    return this.db
      .select()
      .from(postingEvents)
      .where(eq(postingEvents.fingerprint, fingerprint))
      .orderBy(desc(postingEvents.occurredAt))
      .all();
  }

  /**
   * Already-recorded `(fingerprint, reason)` keys for shadow duplicate events.
   * Layer 2 runs in shadow mode over the full active corpus on every dedup and
   * delivery cycle; checking this set avoids re-inserting the same historical
   * pairs 8x/day into `posting_events` while still recording every newly
   * discovered pair once.
   */
  findRecordedShadowDuplicateKeys(): Set<string> {
    const rows = this.db
      .selectDistinct({
        fingerprint: postingEvents.fingerprint,
        reason: postingEvents.reason,
      })
      .from(postingEvents)
      .where(
        and(
          eq(postingEvents.stage, "dedup-similarity"),
          eq(postingEvents.outcome, "shadow_candidate"),
        ),
      )
      .all();
    const keys = new Set<string>();
    for (const row of rows) {
      if (row.fingerprint && row.reason) {
        keys.add(`${row.fingerprint}\0${row.reason}`);
      }
    }
    return keys;
  }

  /**
   * Already-recorded `(fingerprint, reason)` keys for prefilter rejections
   * under a specific `criteriaHash`. Without this, every `scoreAndDeliver` run
   * re-inserts a rejection row for every unnotified posting in the corpus
   * (~13k rows twice daily) even when neither the posting nor the criteria
   * changed, inflating `posting_events` into the millions.
   */
  findRecordedPrefilterRejections(criteriaHash: string): Set<string> {
    const rows = this.db
      .selectDistinct({
        fingerprint: postingEvents.fingerprint,
        reason: postingEvents.reason,
      })
      .from(postingEvents)
      .where(
        and(
          eq(postingEvents.stage, "prefilter"),
          eq(postingEvents.outcome, "rejected"),
          eq(postingEvents.criteriaHash, criteriaHash),
        ),
      )
      .all();
    const keys = new Set<string>();
    for (const row of rows) {
      if (row.fingerprint) {
        keys.add(`${row.fingerprint}\0${row.reason ?? ""}`);
      }
    }
    return keys;
  }

  /**
   * Fingerprints that already have a recorded `collect` event with `outcome`
   * (`already_seen` or `too_old`). Recording the first occurrence preserves
   * per-posting auditability while preventing 6x-daily sweeps from appending
   * thousands of identical rows forever (`runs.already_seen_count` and
   * `postings.last_seen_at` already carry the per-run and latest-sighting
   * facts).
   */
  findRecordedCollectFingerprints(outcome: string): Set<string> {
    const rows = this.db
      .selectDistinct({ fingerprint: postingEvents.fingerprint })
      .from(postingEvents)
      .where(
        and(
          eq(postingEvents.stage, "collect"),
          eq(postingEvents.outcome, outcome),
        ),
      )
      .all();
    const fingerprints = new Set<string>();
    for (const row of rows) {
      if (row.fingerprint) fingerprints.add(row.fingerprint);
    }
    return fingerprints;
  }
}
