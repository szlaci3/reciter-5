# Reciter Learning Data Contract v1

This contract defines version 1 learning data and deterministic planning rules for Reciter. External services prepare incoming texts, and news gathering stays outside Reciter. Reciter owns the library, repertoire, playlists, and progress. Preparation reads only the signed-in account's inbox, repertoire, and progress needed to plan. The machine-readable envelope schema is defined in [learning-contract.schema.json](../learning-contract.schema.json).

## Account Ownership and Isolation

Every entity, cross-reference, identifier, progress event, revision, and retry key is explicitly owned by one accountId and scoped within that account. Identical identifiers in different accounts represent completely distinct records. All engine inputs, outputs, and legacy imports require a trusted caller-supplied accountId context; requests missing it, or containing foreign or mixed-account records or references, are rejected atomically with no partial writes. Switching accounts clears active drafts, caches, and pending selections so no state leaks across accounts.

## Entities and Relationships

A library document holds user text outside learning until explicitly opted in. A topic represents one opted-in repertoire piece bound to one immutable original text. A variant is an immutable derived text created directly from that original, linked to its topic, target stage, contentLengthPct, and original textHash. Summaries preserve names, facts, and key qualifications without chaining summaries.

An inbox item holds prepared incoming text awaiting a title-only decision. A schedule record tracks rotation status, due state, retirement, and reactivation for one topic. A draft playlist represents an unapproved interview. A published package represents an approved playlist for one local date with unique topic and occurrence entries.

An occurrence links one topic and chosen variant to one playlist entry. Progress attaches to one occurrence and tracks playback position, furthest coverage, completion, and update time. Listening outside a scheduled occurrence is personal playback.

## Inbox and Opt-In

The morning interview checks the inbox first and shows titles only by default. The user chooses what to include. Unselected items stay for later unless dismissed. Manually added library documents remain outside the repertoire unless explicitly opted in. Retiring or removing a topic preserves the full original in the library.

## Originals, Variants, and Coverage

Each topic keeps its original permanently with a revision and a textHash fingerprint. Derived variants carry their own textHash and reference the original textHash. Active topics and variants keep contentLengthPct from 1 to 100. Eight-character hexadecimal FNV-1a formatting for textHash and HTTPS-only source restrictions apply only to legacy compatibility, not universal requirements.

Coverage uses UTF-16 code unit offsets over normalized text formed by trimming, splitting on blank lines, dropping empty paragraphs, and rejoining with two newlines. A progress event contains accountId, eventId, occurrenceId, topicId, textHash, offset, heardThrough, completedAt, and updatedAt. Coverage advances only through contiguous playback; seeking forward does not raise heardThrough or count as listening. For a fixed accountId, topicId, occurrenceId, variantId, and textHash, heardThrough never decreases. Replaying an eventId with identical payload is a safe no-op; reusing an eventId with a different payload is a conflict rejected atomically. Completion requires heardThrough to equal normalized length with non-null completedAt no later than updatedAt, and once recorded it is sticky and triggers stage advancement only once.

## Schedule Stages and Overrides

The schedule advances only after completed listening, computing each next due date from the local calendar date of actual completion rather than the scheduled due date. A topic plays the full original initially and again 1 day after completion. Next, a half-length review becomes due 1 day later and repeats 3 days after completion. A quarter-length review follows 7 days after completion, then 3 to 5 key points 14 days after completion. Completing the final stage retires the topic.

Users may request extra practice, longer or shorter summaries, or special treatment during preparation. Overrides alter the selected variant or entry without overwriting the original or breaking future stage dates.

## Practice, Retirement, and Reactivation

Playing a library item independently records personal listening and leaves the review schedule unchanged. Extra practice creates a distinct occurrence and never advances the regular due stage. Retired topics stay out of routine reviews until explicitly reactivated into rotation; reactivation defaults to the initial full-original stage unless the user specifies another stage override.

## Drafts, Publishing, and Retries

An interrupted interview stays a private draft for one local date. Preparation finishes with one short playlist outline and estimated duration. Approval publishes immediately to desktop and mobile.

Each package carries an accountId, stable id, local date, strictly increasing revision, and unique topicId and occurrenceId entries; priority labels Must, Should, or Can apply only to legacy compatibility, not universal requirements. Revising today's playlist increments revision, prevents duplicates, and preserves occurrenceId and progress only when accountId, topicId, occurrenceId, variantId, and textHash are all unchanged. Identical publish retries within the same account are idempotent via stable ids; a higher revision may change content, while conflicting content at the same revision or stale revisions are rejected atomically without changing stored data. File import remains the fallback, and transfers must clearly report publication success or failure.

## Deterministic Planning Engine

Engine inputs are trusted caller-supplied accountId and ids, local calendar date, IANA time zone, current timestamp, inbox items, topics, originals and variants, schedule state, active draft, published packages, progress, user selections, explicit carry decisions, and overrides.

Engine outputs are draft or publishable package state, ordered entries with variant hashes and resume offsets, carried or skipped unfinished items, grouped review proposals, overdue flags, stale or missing progress warnings, retirement updates, and conflict errors.

Ordering places new selections first in selection order, then explicitly carried unfinished items ordered by oldest source date then selection order, then due reviews ordered by oldest due date then topicId. Remaining ties break deterministically by caller-supplied topicId, then selection order. When a topic falls into multiple categories, it appears once in its highest-precedence group (new selection over carry over due review) without duplicating entries. Due dates use the local calendar date and time zone rather than fixed 24-hour spans so daylight saving changes never shift due days.

Unfinished items are offered for carry at the next interview even after missed days; an unchanged carry retains its occurrenceId and resumes at its saved offset only when kept, whereas every new scheduled listen, changed variant, changed textHash, new selection, or extra practice creates a distinct occurrenceId even for identical text. Each overdue topic appears once without stacking missed repetitions. Retaining progress across revisions requires unchanged accountId, topicId, occurrenceId, variantId, and textHash. Incompatible text or variant changes invalidate old occurrence progress for scheduling and flag it rather than merging silently. Missing or lagging progress produces explicit warnings.

## Legacy v1 Compatibility Limits

Legacy learning.js v1 uses reciter-package version 1 and reciter-progress version 1 with 25 MiB and 10,000-item limits, safe integer timestamps, and bounded ASCII ids; these limits, along with HTTPS-only sources, priority labels, and FNV-1a fingerprint formatting, apply only to legacy compatibility, not universal requirements. It maps topicId onto one mutable document id, lacks draft, inbox, schedule, stage, and immutable original records, and keeps one progress row per occurrenceId. When text updates under a new revision, ensureOccurrence resets progress for the new textHash. Because legacy v1 maps topicId to one mutable document, importing a derived variant into that slot would permanently overwrite the immutable original and destroy source lineage; legacy variant imports must therefore never replace original documents. Legacy imports require trusted caller accountId context and reject foreign or mixed records atomically. New contract fields must remain additive so legacy readers never overwrite originals or conflate personal listening with scheduled reviews.

## Validation

Validation requires `python3.11+`, `jsonschema 4.26`, and system timezone data. Run the reference validator and contract tests with:

- `python3 validate_learning.py demo fixtures/learning-valid.json`
- `python3 -m unittest test_learning_contract`

Wire field units: `offset`, `heardThrough`, `resumeOffset`, and `normalizedLength` are UTF-16 code unit counts over normalized text; `contentLengthPct` is an integer from `1` to `100`; `localDate` and `dueDate` are `YYYY-MM-DD` dates in the supplied IANA `timeZone`; and timestamps (`now`, `createdAt`, `updatedAt`, `completedAt`, `lastCompletedAt`) are RFC 3339 date-time strings.

Ordering and revisions: published revisions for a given `packageId` are strictly ascending integers starting at `1`, and `progressEvents` are ordered in ascending `updatedAt` order (with `completedAt <= updatedAt` when non-null) so `heardThrough` never decreases for a fixed `(accountId, topicId, occurrenceId, variantId, textHash)`.

Draft/proposed package convention: `input.mode` selects the expected output state (`draft` or `propose`). An unapproved interview (`mode: "draft"`) populates `output.draft` with `output.proposedPackage` set to `null`; a publishable plan (`mode: "propose"`) populates `output.proposedPackage` with `output.draft` set to `null`, and `output.entries` matches `output.proposedPackage.entries`. Both may be `null` only when `output.conflicts` is non-empty and `output.entries` is empty.

Deterministic identifiers: selections use caller-supplied `occurrenceId` values, and carries retain `sourceOccurrenceId` when unchanged or use a caller-supplied `newOccurrenceId` when changed. Derive fresh review occurrence IDs deterministically as `<packageId>:<topicId>:review` and draft IDs as `<packageId>:draft`. Preserve existing IDs on retry for the same `(accountId, packageId, topicId)` review occurrence or `(accountId, packageId)` draft; only if a derived ID collides with a different existing ID in the same account, append a deterministic numeric suffix (`-2`, `-3`, ...).
