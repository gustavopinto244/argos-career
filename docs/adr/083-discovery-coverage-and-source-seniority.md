# ADR-083 — Expand discovery coverage and honour source-declared internship signals

## Status

Accepted

## Date

2026-11-29

## Context

A live read-only discovery audit across the active HTTP sources (Gupy, CIEE,
InfoJobs, NerdIn, 99jobs) plus a public visitor sample on LinkedIn on
2026-11-29 measured 21 pre-filter-passing vacancies under the current
configuration versus 30 additional open (< 90 days) profile-aligned or
closely adjacent internships missed across five concrete mechanisms:

1. **Gupy pagination and title-filter truncation.** `GupyCollector` requested
   `limit=10` up to `DEFAULT_MAX_RESULTS = 50`. Three baseline Rio queries
   truncated (`estágio` 50/62, `estagiário` 50/87, `estagiária` 50/62),
   dropping Infnet's `Estágio em Tecnologia` and Data Analytics roles.
   Meanwhile, requiring a literal `jobName` missed Gupy internships whose
   titles use program names rather than `"estágio"` (e.g. ZG Soluções's
   `Acelera ZG`, remote, declared `vacancy_type_internship`). Live probing
   confirmed `portal.gupy.io/api/job-search/jobs` honours `limit=50` per page
   and returns the complete Rio (155) and remote (30) internship inventory
   when queried with `type=vacancy_type_internship` and no `jobName`.
2. **Source-declared internship seniority ignored by `titleRequired`.**
   `Posting.seniority` already existed in the domain entity and SQLite schema,
   but no normalizer populated it. Genuine internships declared by the source
   (`vacancy_type_internship` on Gupy, `Regime de contratação de tipo Estágio`
   on InfoJobs, `opportunity_level_ids[]=3` on 99jobs, `tipoVaga: "ESTAGIO"`
   on CIEE) were rejected as `title_missing_required_term` whenever the title
   omitted `"estágio"` (e.g. `Acelera ZG`, `Desenvolvedor Full Stack`).
3. **Narrow track vocabulary and missing structured source fallbacks.**
   Title-only routing rejected `Estagiário de Redes` (Anbima), `Estagiário de
Web Development` (InfoJobs remote), `Estágio em Tecnologia` (Infnet),
   `Estágio em Suporte e Implantação` (99jobs remote), `Estagiário de Telecom`
   (InfoJobs), `Estagiário de Implantação` on NerdIn (an IT-exclusive board),
   and generic `"Estágio"` titles carrying InfoJobs's structured
   `Área e especialização profissional: Informática, TI, Telecomunicações`
   platform header.
4. **InfoJobs Niterói gap and `--since-days` backfill disconnect.** InfoJobs
   had no Niterói queries despite Niterói being in `location.cities` (missing
   `GANUTTRIR — Estagiário de TI`). Furthermore, `executeCollect` never passed
   widened recency windows (ADR-079's deferred backfill case) down to queries
   carrying `maxAgeDays: 7`.
5. **1-day ingestion recency cutoff.** `collection.recencyDays: 1` permanently
   dropped recent postings (2–7 days old) that first entered search results
   after day one, while `maxAgeDays: 7` already bounds recency at the
   pre-filter.

## Considered options

### Add more narrow `jobName` queries to Gupy

Rejected. Adding narrow terms per technology chases title phrasings one by one,
increases request count, and still misses program-titled roles like
`Acelera ZG`. Querying `type=vacancy_type_internship` without `jobName` at
`limit=50` uses fewer HTTP requests (~9 vs ~55+) and eliminates truncation
across Rio and remote inventory while `rejectUnknownTrack: true` keeps off-area
roles out of LLM spend.

### Classify tracks from raw description text

Rejected, preserving ADR-082. Employer descriptions contain enough generic HR
boilerplate (`sistemas`, `desenvolvimento`, `segurança`) to trigger mass false
positives. Fallback routing is restricted strictly to (a) explicit IT-only
sources configured via `sourceDefaultTrack` (`nerdin`) and (b) InfoJobs's
deterministic top-of-description platform header
`Área e especialização profissional: Informática, TI, Telecomunicações`, both
guarded by explicit non-IT title exclusions.

### Bypass `titleRequired` for `trainee` seniority as well

Rejected per operator scope: current search focus is strictly internships and
intern roles, not graduate trainee programs. `GupyNormalizer` still maps
`vacancy_type_trainee` honestly to `seniority: "trainee"` as a factual field,
but `applyPreFilter` only exempts `seniority === "internship"` from
`titleRequired`.

### Widen InfoJobs scheduled `maxAgeDays` from 7 to 30

Rejected per operator preference for recent postings only. Scheduled InfoJobs
queries remain at `maxAgeDays: 7`; instead, `executeCollect` widens
`query.maxAgeDays` dynamically only when the source's computed recovery window
or an explicit `--since-days` call exceeds it.

## Decision

- Raise `GupyCollector`'s `DEFAULT_PAGE_SIZE` from `10` to `50`. Replace the
  18 narrow/truncated Gupy Rio/Remote/Niterói/São Gonçalo queries in
  `config/criteria.yaml` with 6 `type: vacancy_type_internship` queries
  without `jobName` (Rio `maxResults: 250`, Remote `100`, Niterói/São Gonçalo/
  Duque de Caxias/Nova Iguaçu `50`), keeping the 4 narrow nationwide tech
  queries as fallback.
- Populate `Posting.seniority` from authoritative source metadata in
  `gupy-normalizer.ts`, `ciee-normalizer.ts`, `infojobs-normalizer.ts`
  (`Regime de contratação de tipo Estágio` only — never `Senioridade:
Estagiário`, which InfoJobs also assigns to `Jovem Aprendiz`), and
  `ninetyninejobs-collector.ts`/`ninetyninejobs-normalizer.ts`.
- In `applyPreFilter`, accept `posting.seniority === "internship"` at the
  `titleRequired` gate while keeping `titleBlocklist` first. Add `aprendiz`
  and `jovem aprendiz` to `titleBlocklist` in `config/criteria.yaml` to block
  apprenticeship postings mislabelled as `Estágio` (6 observed live on
  InfoJobs).
- Expand `tracks` with corpus-verified phrases (0 false positives measured
  across >4,500 stored + live titles): `web development`, `software
development`, `estágio/estagiário(a)/pessoa estagiária em/de tecnologia`
  (`dev`); `redes` (`security`, paired with `redes sociais` in
  `trackExclusions.security`); `suporte e implantação`, `implantação de
sistemas`, `telecom`, `telecomunicações` (`automation`); `engenharia de
dados`, `engenheiro(a) de dados` (`data`).
- Add `sourceDefaultTrack` to `CriteriaSchema` (`nerdin: automation` in
  `config/criteria.yaml`) plus InfoJobs structured IT-category header fallback
  in `applyPreFilter`, both guarded against non-IT titles (`suporte acadêmico`,
  `comercial`, `administrativo`, `química`, `eletrotécnica`, etc.).
- Add InfoJobs Niterói queries (`estagio ti`, `estagiario ti`, `maxAgeDays: 7`),
  omit `search[term]` on 99jobs when `jobName` is absent (already filtered by
  `opportunity_level_ids[]=3`), widen `collection.recencyDays` from `1` to `7`,
  and pass widened recovery/`--since-days` windows through to queries carrying
  `maxAgeDays`.

## Consequences

- Gupy collection issues ~5x fewer HTTP requests per cycle while removing
  truncation across Rio/remote internship inventory.
- Source-declared internships without `"estágio"` in the title and IT-titled
  internships using `redes`, `web development`, `tecnologia`, `telecom`, or
  `implantação` now reach scoring without loosening `rejectUnknownTrack`.
- Trade-off: changing `config/criteria.yaml` rotates `criteriaHash`, so
  existing unnotified postings are re-evaluated once under the updated rules
  (no already-notified posting is re-delivered). InfoJobs's structured header
  fallback depends on InfoJobs keeping its Portuguese metadata prefix; if that
  format changes, the fallback degrades safely to title-only matching.
- Reversal: revert the `criteria.yaml`, normalizer, and pre-filter changes; no
  database schema migration or fingerprint rewrite is involved.
