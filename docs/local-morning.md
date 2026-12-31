# Local morning package

Run `npm ci --ignore-scripts` and `npm run build`. Use the built frontend in
`dist/`. The build wraps the unchanged CommonJS engine inside learning.js.
The raw source index alone does not include that wrapper.

For an offline demonstration run
`node --test --test-name-pattern='offline morning|replacement removes|fresh occurrence' library-ui.test.js learning.test.js`.
The app harness supplies the trusted demo account, a fresh IndexedDB and a
recording device voice. It uses the real package file input, confirmation,
package Play button, player and checkpoint handlers. No sign-in service is
needed for the tests. In the app, use Import package, choose
`fixtures/morning.json`, confirm the review and tap the package Play button
with device voice. This file requires an already active account named demo.
The file cannot choose an account or initiate sign-in.

The local reciter-plan v1 wrapper contains a public B44.3 propose input and
two text arrays under texts, keyed by accountId and original or variant id.
Supply the complete original and each selected variant separately, using
the legacy text fingerprint and normalized JS string length. A different
text requires a new variant and occurrence. B47 supplies ordering and
resume positions. Existing local checkpoints win on retries. Importing
a new occurrence for a topic retires its previous incomplete checkpoints
and removes their queue references. Completed rows stay in history.

Export progress retains the legacy events array and adds progressEvents
with planner IDs and UTC instants for the next input. Keep the corresponding
published package history and schedules with the planner input. Append
the B47 proposedPackage when simulating publication. The app does not
publish or operate a schedule service. The adapter reserves b47_ for
managed IDs and rejects IDs exceeding 100 characters after escaping and
timestamps with nonzero submillisecond precision.
