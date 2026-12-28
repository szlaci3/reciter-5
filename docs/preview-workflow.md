# Reciter-5 preview workflow

This repository uses a single production branch (`main`) and two persistent Netlify branch deploys: `horse-preview` for MAASF Horse work and `cx-preview` for direct Codex work. Each branch deploys automatically when pushed. Production remains on `main`; merge only after Laci approves the tested candidate.

For fair Straw comparisons, start both experiments from the same sealed commit, with independent workspaces and acceptance tests. The persistent branches are publication slots for finished candidates, not independent long-term experimental baselines. Do not silently overwrite a divergent branch. Preserve any previous candidate before updating a preview slot.

Preview branches share the existing Neon database during development, so use separate test accounts and synthetic documents. Apply compatible additive migrations explicitly. Keep Gemini and database secrets in Netlify environment settings; do not commit them. The category suggestion key is scoped to preview contexts, not production.
