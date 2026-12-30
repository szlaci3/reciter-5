# Reciter

Your daily learning, spoken.

Reciter runs on Netlify with Device voice and Gemini TTS (Gemini 4 Live). Edge TTS is temporarily unavailable; existing Edge selections are migrated to Device voice. The library, package progress, and listening preferences stay on the device.

## Deploy to Netlify

Connect this repository to a Netlify site. The committed netlify.toml builds with Node 22 and `npm run build`, publishes `dist/`, and deploys the synchronous functions under `netlify/functions`. Use a deploy preview for acceptance testing.

Set `GEMINI_API_KEY` as a secret environment variable in Netlify's **Functions** scope and appropriate deploy context (Deploy Previews for acceptance, Production after approval). Use a Google project with access to `gemini-4-live`. Do not expose it through build-time frontend variables or source control. Device voice remains available without the key. A readiness check confirms configuration; only successful synthesis verifies provider credentials, access and quota.

The app uses same-origin `/api/gemini-ready` and `/api/gemini-speech` routes. The function opens a bounded outbound Gemini Live WebSocket for each chunk, collects mono 24 kHz PCM and returns WAV audio. Each synthesis has a 25-second provider timeout and a bounded response size within Netlify's buffered-response limit. A best-effort 16-chunk cache on warm instances can reduce repeated requests; it is not durable or shared across instances. No separate hosting service is needed.

Because the app no longer uses a user access key, synthesis is a public endpoint on the deployed site. Browser cross-origin requests are rejected as a basic safeguard; direct clients can still invoke the endpoint. Use Netlify and Google usage controls and monitor quota/cost. The implementation uses standard synchronous functions without requiring paid add-ons; actual free-tier allowance and model access depend on the accounts. Set provider quotas and budget controls before making a publicly reachable production site available.

Users moving between website origins must export their library from the original site and import it on the Netlify site. On the same origin, no storage reset or schema change is required. Obsolete service credentials are removed from browser session storage.

## Local checks

With Node 22 or later:

```sh
npm ci
npm test
npm run build
```

The build copies only allowlisted static assets. For end-to-end local routes, use Netlify Dev (`npx netlify-cli dev`) with a private `GEMINI_API_KEY` in the process environment. The optional `npm run smoke:gemini` calls the actual Netlify speech handler locally with a generic sentence and validates the WAV header and payload. It uses no browser speech fallback.

## Content library

Reload the same site in the same browser to preserve existing documents.

Choose a colored document card to open its title and text in the editor and load it into the existing player. **New document** creates an empty document ready for editing. Titles, text and topic tags save automatically; wait for **Saved on this device** before closing the page. Editing text or changing documents stops playback and resets the passage. Renaming, tagging, searching and sorting preserve the current playback position. The last selected document opens again on reload; playback position is not saved across reloads.

Each document has a stable ID, title, text, identity color, creation/modification timestamps, and a revision used to detect conflicting edits from another tab. The twelve dark colors all support white text at a contrast ratio of at least 4.5:1. Colors persist after renaming, editing, and reloading; all palette colors are used before reuse. Cards start in creation order. **Sort by** offers oldest/newest created, recently updated, and title A–Z. **Search** matches all entered words across title, full text and tags, ignoring case. **Topic** filters by a tag; search and topic filters work together. Filtering does not change the open document. View controls reset on reload.

Enter comma-separated **Topic tags** in the editor. Empty and repeated tags are removed, ignoring case; tags do not control document identity colors. **Duplicate** saves pending edits, then opens an independent copy with its own ID and a different color from the source, retaining the text and tags.

**Move to Trash** retains the document and its color. Choose **Show → Trash** and open a card to view/listen to its read-only contents, **Restore** it, or **Delete permanently**. Permanent deletion is available only in Trash and asks for confirmation naming the document. Trash is never automatically emptied. Restore retains the original ID, creation date, content, tags and color. Trashing or deleting the selected document opens another active document if available; otherwise the editor and player are empty until you choose or create one. Emptying the library does not reimport the old pasted text.

Database version 2 adds tags and Trash metadata to existing records without replacing their IDs, text, colors, timestamps or revisions. Saves, duplicates, Trash/restore and deletion use revision checks and transactions so stale tabs cannot silently overwrite or delete newer changes. Failed actions retain the document and can be retried; retrying permanent deletion asks for confirmation again. Backup and transfer are available below the library cards.

The previous saved text becomes the first document once, without removing its original local-storage copy. If no saved text exists, the initial welcome text becomes the first document. Database saves are serialized; switching documents waits for pending edits to save. Save failures retain the visible draft and block switching, with a **Retry** action. Conflicting edits from another tab are not overwritten silently: copy the draft before reloading. If IndexedDB is unavailable at startup, the previous text remains available for listening, but the page explicitly reports that editing will not be saved.

The library belongs to this browser profile and website origin (scheme, address, and port). Use Cloud sync to transfer individual selected documents between devices. Use Export database and Import/Add to transfer or back up the full library. Clearing browser data, browser storage eviction, or ending a private-browsing session can remove the local library. Offline page loading is not supported.

## Backup and transfer

Open **Backup and transfer** below the library cards:

- **Export database** saves pending edits and prepares a snapshot of all documents, including Trash. Tap **Save backup file** to save the JSON file in Files/Downloads. Preparing the link does not itself save a file outside the browser. A newly prepared export replaces the earlier download link.
- **Import database** validates a chosen backup and shows the incoming/current document and Trash counts. **Replace library…** then asks for final confirmation before replacing the entire library, including Trash. Export the current library first if you want to retain a recoverable copy. Empty backups can replace the library with an empty one.
- **Add to database** shows new documents, identical matches and conflicts. Existing documents remain unchanged. Matching IDs with identical title, text, tags, color, dates and Trash state are skipped (internal revisions are ignored). For differing matching IDs, choose **Keep both** (default) or **Keep existing**. Keep both creates imported copies with new IDs, different colors from the existing documents and an “(imported copy)” title suffix. Other content and Trash state are retained. Repeating Keep both can create further copies; the preview shows conflicts each time. Documents with different IDs are treated as separate, even if their text matches.

Backups preserve IDs, titles, text, tags, identity colors, timestamps, Trash state and selected document. Imported conflict copies get new identities as described above. Voice preferences, audio and the old localStorage text copy are not exported or replaced. Importing stops playback and refreshes the editor; export/review does not stop it. Add retains the current selection when available; replacement uses the backup's selection. Files are read locally and never sent to the speech service.

Files must use the Reciter JSON format (`format: "reciter-library"`, `version: 1`, `schemaVersion: 2`, numeric `exportedAt`, `selectedId`, and `documents`). Validation checks every document, unique IDs, field types, dates, revisions, readable dark colors, tags and the selection reference. Limits are 25 MiB and 10,000 documents; an additive result must also remain exportable within those limits. Unsupported versions and malformed files are rejected before import.

Imports commit in one database transaction: storage/quota failures roll back the document, selection and metadata changes. Editing the library after preview invalidates the review, so select the file again. Replacement advances internal revisions and a library generation marker to prevent stale tabs from overwriting restored data; those tabs must reload, preserving any unsaved draft first. The imported library is marked migrated, so an empty import does not resurrect the old pasted text. These operations transfer files; they do not provide automatic sync.

## Playback and fallback

Choose Device voice or Gemini TTS. Device voice uses native browser speech immediately without any function requests. Daniel is the preferred phone voice when available. Gemini uses the existing sentence-aware segmentation (target 300 characters, hard limit 900), default Gemini voice, and HTML audio playback. Pitch applies to Device voice only; speed applies to both engines.

When readiness is unknown or stale, Gemini starts with Device voice while checking the function. Six bounded readiness attempts retain the previous timing, with a 12-second timeout and three-second delay. A missing server key is reported immediately. Connect can retry without stopping playback. If readiness succeeds, the next unread speech segment is prepared in the background. The player switches only at a segment boundary when matching Gemini audio is ready; otherwise Device voice continues. Connect before Play for a clean comparison.

During Gemini playback, the player prepares one upcoming chunk, including the first segment of the following passage, without delaying the current audio. A failed request falls back to Device voice for the remainder of the passage and retries Gemini at the next passage. A Gemini synthesis request is bounded to 29 seconds on the client and is not retried within the same chunk. The UI identifies the actual engine and reports fallback reasons. A successful readiness response or Device voice playback does not verify Gemini audio.

Pause and Resume preserve the current audio position. Stop, navigation, text/document/source changes and completion cancel pending work. A change to speed prevents reuse of stale prepared audio. Current passage boundaries remain fixed during fallback to prevent omitted or repeated text. Device voice uses shorter 220-character chunks when selected directly. Media Session play/pause and interruption reconciliation use the existing shared player. Some mobile browsers may ask for another tap before audio begins or resumes.

## Daily learning packages

Import a JSON learning package under **Daily listening**. Review and apply it, then open its dated card to see Must / Should / Can topics. Tap a topic to listen, or use the package Play button to start the first unfinished topic. Playback continues through the sections; a completed package can be replayed. The bottom player and package button control the same audio.

Progress saves automatically. Reopening restores the current spoken-segment boundary without autoplay; a short fragment may repeat. Export listening progress and give that JSON file to the preparation skill in Codex. Ratings and full source versions stay there.

Reimporting a package updates matching topics. Unchanged text retains progress; changed text starts afresh. Trash updates are explicit. For corrections, use the preparation skill so the full and shortened versions agree. Conflicting mobile edits are preserved and reported.

Database backups now include packages and progress (schema 3); older schema-2 backups remain importable. **Import learning package** is separate from backup **Add to database**, which retains its existing conflict choices.

## Selected-document sync

Reciter includes an explicit **Cloud sync** panel (`cloud-sync.js`) backed by the Netlify Function at `netlify/functions/reciter-sync/index.js`. Sync is strictly manual and one document at a time: there is no background polling, bulk upload, automatic library import, or network request while editing normally.

- **What is synced**: Only the `title`, `text`, and `tags` of a single explicitly uploaded or downloaded ordinary (non-Trash, non-learning-package) document.
- **What stays on this device**: Daily learning package topics, Trash documents, identity colors, timestamps, voice preferences, audio, listening progress, database backups, and per-account sync metadata (retained across sign-out for future reconnection). Downloaded copies remain in this browser after you sign out.
- **Conflict handling**: Sync metadata is stored per opaque account ID and document ID in Dexie `meta`, separating server revision from local revision and persisting a stable `mutationId` before sending. Stale uploads (`409`) leave both copies untouched. Explicit downloads create a new local copy if no matching ID exists, and replace an existing copy only when its local revision matches the last synced revision for that account; otherwise both copies are kept.
- **Email confirmation**: Netlify signup confirmation links return `#confirmation_token=...`. On page load, `cloud-sync.js` removes that token from the URL before sending a bounded same-origin `POST /api/reciter/session` with `{action:'confirm', token}` and never keeps the token in storage, logs, or UI text.
- **Schema migration**: Apply `netlify/database/migrations/20261226130000_reciter_sync.sql` manually to the target Neon database. It defines the immutable revision table `reciter_sync_documents` with primary key `(account_id, document_id, revision)` and unique `(account_id, mutation_id)`.
- **Runtime requirements**: Netlify Identity provides authentication. The sync function reads `RECITER_DATABASE_URL` at runtime and queries Neon over HTTPS. When the database is unconfigured or unavailable, signed-in document requests return `503`. Local editing and Identity session requests can still work.
- **Session restoration**: Sign in once per browser profile and site. The server sets Secure, HttpOnly, SameSite=Lax cookies. The access cookie follows the provider lifetime (up to one day), and the refresh cookie lasts up to 30 days per renewal, subject to earlier provider revocation. On startup the app verifies the session with Identity. After an unauthorized request it can renew and retry once for the same account. Temporary outages leave the refresh cookie available for retry. Signing out blocks automatic restoration on this site even if the logout request fails. Clearing browser data, private browsing or an expired or revoked refresh token may require another login.
- **`/api/reciter/session`**: `GET` returns `200 {user:null}` or `200 {user:{id,email}}`. `POST` accepts `{action:'signup'|'login'|'logout'|'confirm'|'restore', email?, password?, token?}` with exact same-origin JSON, `verifyRequestOrigin`, and bounded body size. Signup returns `202` with a confirmation-email instruction. Login returns `200 {user:{id,email}}` and logout returns `200 {user:null}`. Confirmation verifies the signup token with Netlify Identity and returns `200 {user:null}` so the user can log in. Invalid or expired links return `400`.
- **`/api/reciter/documents`**: Requires an authenticated Identity session (`401` when signed out) and scopes every query by verified `user.id`. `GET` with no query returns `{documents:[{id,title,revision}]}` in stable order; `GET ?id=...` returns `{document:{id,title,text,tags,revision}}` or `404`. `PUT` requires exact same-origin JSON and validated `{id,title,text,tags,baseRevision,mutationId}`, performing an atomic conditional insert (`baseRevision=0` creates revision `1`). Identical `(mutationId, input)` replays return the original revision; stale revisions or reused `mutationId` with different input return `409`.

### Test categories and suggestions in a deploy preview

1. Apply `netlify/database/migrations/20261228010000_categories.sql` to the preview Neon database as its owner. Run `GRANT SELECT, INSERT, UPDATE ON TABLE public.reciter_sync_categories, public.reciter_sync_category_assignments TO reciter_sync_runtime;` on that same database. Keep the preview branch's existing restricted `RECITER_DATABASE_URL` scoped to its own test database.
2. Set `RECITER_CATEGORY_GEMINI_API_KEY` in Netlify only for the preview branch. Use a Gemini Free Tier project with billing disabled and access to Gemini Decision 2 and both Flash-Lite models. Mark the value as secret and choose Functions scope where available. Keep the key in Netlify's environment settings. Suggestions stay unavailable without this separate key, while manual categories remain usable.
3. In Cloud sync, sign into a test account and select a synthetic ordinary document. **Suggest category** sends its title, up to 6,000 characters of text, and the current category tree to Gemini. Review, edit or ignore the suggested assignment. Applying it saves the category and assignment locally. **Sync categories** sends category changes across devices on request.

With an existing category tree, Gemini Decision 2 chooses an existing category or indicates that a new one is needed. Gemini 3.5 Flash-Lite names new categories, handles empty trees and takes over if routing fails transiently or returns an unusable answer. Gemini 3.1 Flash-Lite backs up 3.5 once on transient or unusable replies. An exhausted quota returns a message so you can continue manually.

### Configure a sync deploy preview

1. In Netlify, check **Usage & billing → Billing details → Plan**. Keep Free Legacy. Confirm with Netlify Support that this site's Legacy Identity service level costs $0 and includes email/password registration, confirmation email delivery and server-side user verification for the Deploy Preview. Once confirmed, enable Identity on the test site, select **Identity → Registration → Registration preferences → Open**, and keep email autoconfirm off. Identity supplies its runtime settings automatically. [Legacy pricing](https://docs.netlify.com/manage/billing/billing-for-legacy-plans/legacy-pricing-plans/) · [Identity service levels](https://docs.netlify.com/manage/security/secure-access-to-sites/identity/plans-and-pricing/) · [Registration settings](https://docs.netlify.com/manage/security/secure-access-to-sites/identity/registration-login/)
2. After confirming the Neon organization is on the **Free** plan, create a dedicated preview project and use its `neondb` database. Apply the `.sql` migration above as the database owner using Neon's SQL Editor. In an owner `psql` session on that same database, create the restricted runtime role below. Set its password with `\password` using a unique, long, randomly generated URL-safe password from a password manager. [Neon plans](https://neon.com/docs/introduction/plans) · [SQL Editor](https://neon.com/docs/get-started/query-with-neon-sql-editor) · [Postgres roles on Neon](https://neon.com/docs/reference/compatibility)

   ```sh
   psql -X -W 'host=<Neon-host> dbname=neondb user=<owner-role> sslmode=require'
   ```

   ```sql
   CREATE ROLE reciter_sync_runtime LOGIN;
   GRANT CONNECT ON DATABASE neondb TO reciter_sync_runtime;
   GRANT USAGE ON SCHEMA public TO reciter_sync_runtime;
   GRANT SELECT, INSERT ON TABLE public.reciter_sync_documents TO reciter_sync_runtime;
   ```

   ```text
   \password reciter_sync_runtime
   ```

3. In the Netlify project, open **Project configuration → Environment variables → Add a variable**. Set `RECITER_DATABASE_URL` to `postgresql://reciter_sync_runtime:<password>@<Neon-host>/neondb?sslmode=require`, using the host from Neon's **Connect** dialog. Mark it secret where offered. Use a value for the specific preview branch (or **Deploy Previews** when testing on a dedicated project), with no Production value. Use **Functions** scope where available. Legacy interfaces may offer only all scopes, so build only trusted code for that context. Enter the URL in Netlify and keep it out of Git, build output, and chat. `GEMINI_API_KEY` is optional for this sync test. [Deploy contexts and secrets](https://docs.netlify.com/build/environment-variables/overview/) · [Functions environment variables](https://docs.netlify.com/build/functions/environment-variables/) · [Neon connection strings](https://neon.com/docs/serverless/serverless-driver)
4. Create or redeploy the Git-based Deploy Preview for the exact candidate commit. In two clean browser profiles, use the same preview URL. Confirm signup using a test inbox, log in, upload one synthetic document, and download it on the second profile. Confirm title, text, and tags match. If the email link contains `#confirmation_token=…` but targets the primary site, use the same fragment at the verified preview URL in your browser. Keep the link private. Sign in with a second test account and confirm its cloud list is empty. Record the first document request after Neon has idled and a second request on the warm compute. [Deploy Previews](https://docs.netlify.com/deploy/deploy-types/deploy-previews/) · [Neon scale to zero](https://neon.com/docs/introduction/scale-to-zero)
- **Caching and errors**: All responses use `Cache-Control: no-store`, bounded request reads, and sanitized error payloads without provider details, passwords, tokens, or stack traces.

## Acceptance testing

- Verify both functions and the app in the Netlify deploy preview with the server-only key. Confirm the WAV plays and the UI explicitly reports **Actual: Gemini TTS · gemini-4-live**. Device voice fallback is a separate outcome.
- Compare Gemini narration with the original text at several playback speeds, including long multi-passage text, next/previous, pause/resume, Stop, Replay, segment prefetch and learning-package playback.
- Verify missing key, invalid credentials, network issues and quota errors fall back to Device voice and that the next passage can recover.
- On the target phone, check voice availability, autoplay/permission prompts, background/interruption/headset controls and backup/restore. Automated simulated-browser checks cannot verify physical audio output or these mobile behaviors.

Provider details: [Gemini Live API](https://ai.google.dev/api/live). Hosting limits: [Netlify Functions configuration](https://docs.netlify.com/build/functions/configuration/).
