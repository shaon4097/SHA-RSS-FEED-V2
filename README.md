# SHA-RSS-FEED-V2

A local medical RSS reader. The server refreshes configured feeds every 15 minutes while it is running and saves articles and local open counts in `rss.db`.

## Project layout

- `app.ts`, `server.ts`, `src/`, `index.html`, and `style.css` make up the RSS reader app.
- `tests/` contains the app's tests; `packages/fsm/` is the FSM workspace used by the app.
- `parser-share/` is an independently buildable and publishable feed-parser package. It is not used by the app; see its README for its own build and test commands.
- `.vscode/` and `.github/` contain editor configuration and CI workflow files.

## Run on a laptop

Install **Node.js 22.13 or newer** (npm is included), then open PowerShell, Terminal, or a command prompt:

```sh
git clone https://github.com/shaon4097/SHA-RSS-FEED-V2.git
cd SHA-RSS-FEED-V2
npm ci
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Keep the terminal window open while using the app; press `Ctrl+C` to stop it. On later runs, open the project folder and use:

```sh
npm start
```

`npm run dev` builds the app and starts the server. `npm start` starts the most recently built version. To rebuild after updating the code, run `npm run dev` again.

To add a source, enter its feed URL or publisher homepage and choose **Preview feed**. The preview shows article links from the feed XML and does not save the source. Open an article directly from the preview, choose **Add this source** to keep it, or **Not now** to dismiss it. Use the star beside a source to pin or unpin it; pinned sources stay above the rest in this browser.

## Local and future hosting configuration

By default, the server listens only on `127.0.0.1:3000`, and the browser uses same-origin API paths. The feed registry is kept in SQLite. `feeds.json` is only a one-time bootstrap for a new empty database; after that, verified RSS/Atom feeds discovered from registered publisher homepages are added to SQLite automatically. Discovery checks at most 12 sites per refresh round, verifies advertised/common candidate URLs as feeds before registration, and revisits a site no more than once per day. Optional process environment variables are:

- `PORT`: server port (default `3000`).
- `HOST`: bind address (default `127.0.0.1`). Only set this to a public interface behind a properly secured deployment.
- `CORS_ORIGINS`: comma-separated exact `http(s)` origins allowed to call the API cross-origin; it is empty by default.
- `SNOMED_RF2_DESCRIPTION_FILE`: optional path to an extracted, licensed SNOMED CT English Description Snapshot.
- `WHO_ICD_CLIENT_ID` and `WHO_ICD_CLIENT_SECRET`: optional WHO ICD API client credentials. Keep them in local environment configuration or a secret manager, never in source control.

No API key is needed for the default local RSS reader. The optional WHO ICD-11 integration uses its client credentials only when both are configured; SNOMED mapping reads a local licensed RF2 file. Keep credentials in local environment configuration or a secret manager, never in source control. The current SQLite database and feed list are single-user/local. Public multi-user hosting needs authentication, per-user data isolation, TLS/reverse-proxy configuration, backups, and operational limits before exposure.

## Move to another laptop

Clone the repository and run the setup steps above on that laptop. A new database is initially bootstrapped from `feeds.json`; the active feed registry and discovered feeds are stored in `rss.db`. To carry that data over too, stop the server and copy `rss.db` into the project folder on the other laptop.

## Medical terminology

The server automatically synchronizes active English descriptor terms from the National Library of Medicine's public [MeSH RDF SPARQL endpoint](https://id.nlm.nih.gov/mesh/). The sync logic is in `src/feed/meshTerminologySync.ts`; it follows the endpoint's 1,000-result page limit, keeps the previous vocabulary if a page is invalid or unavailable, and checks for updates every 30 days. SQLite's `medical_terms` table is the source of truth.

SNOMED CT can be used to map existing vocabulary terms to concept identifiers without importing its full terminology or changing ranking weights. Obtain and use an RF2 release only under the applicable [SNOMED CT license](https://www.snomed.org/licensing); licensing varies by territory and deployment, and browser/web applications may need special permission. Extract its English Description Snapshot, then set `SNOMED_RF2_DESCRIPTION_FILE` to that file's path. The app maps exact normalized matches to concept IDs in SQLite's `terminology_mappings` table; inactive descriptions and non-English terms are ignored. A malformed or undersized snapshot keeps the previously imported mappings. The mapping sync runs every 30 days when a file path is configured.

WHO ICD-11 MMS mappings use the official API's English search endpoint and exact normalized title matches. Register for an API key at the [WHO ICD API](https://icd.who.int/icdapi) and set both credentials locally to enable sync. The app maps at most 25 existing terms per feed refresh round, preserving prior mappings if the API returns an error. WHO's ICD-11 content is licensed under [CC BY-ND 3.0 IGO](https://icd.who.int/docs/icd-api/license); source URL, release, code and display label are retained. Mapping data is separate from article ranking, so it does not change term weights or PageRank.

On Windows PowerShell, configure locally before running the server (use the path to your licensed RF2 snapshot and your own WHO keys):

```powershell
$env:SNOMED_RF2_DESCRIPTION_FILE = 'C:\path\to\sct2_Description_Snapshot-en_INT_....txt'
$env:WHO_ICD_CLIENT_ID = 'your-client-id'
$env:WHO_ICD_CLIENT_SECRET = 'your-client-secret'
npm run dev
```

`medical-terms.json` is migrated into SQLite once only when the terminology table is empty; afterward, it is a generated export, not a manually maintained source. `src/feed/medicalTermsJson.ts` regenerates it at server startup, after terminology syncs, and after the optional local dataset import. The JSON groups terms under `terms_by_category`; `metadata.category_summary` reports each category's term count and percentage. Categories below 100 entries are marked `needs_review` as a balance warning, not proof that terms are missing. Each term includes its normalized form, category, generic/specific classification, weight, source URL, synonyms, abbreviations, terminology code mappings and update timestamp. Category, specificity and weight are app-derived heuristics; terminology code mappings retain source attribution. The automatic MeSH sync currently imports active English descriptor labels; it does not yet import MeSH synonyms or definitions.

Medical filtering and article ranking read the same live `medical_terms` vocabulary from SQLite on each request; they no longer maintain a separate hardcoded list of medical phrases. The filter uses title, summary and article metadata, while ranking also checks the stored article body. Matching uses the shared normalized phrase matcher and each term's stored weight. Ranking annotates matched concepts with per-field frequency and offsets, and stores them in SQLite tables `article_term_postings`, `article_term_stats` and `article_term_index_state`. The stored index covers every article in the medical, drug and discovery feeds. It is rebuilt when the vocabulary changes (`medical_terms` content) or when a feed refresh saves articles, and is reused on later requests when nothing changed. BM25 uses positive, smoothed IDF computed from the whole stored corpus (document count, average field lengths and per-term document frequency), with configurable title, summary, body and metadata boosts. Its bounded score is saturated into `0–1` and capped by the strongest matched term weight before it is blended into relevancy. Newly fetched articles are indexed only when medical ranking runs. PageRank remains an independent article-level ranking factor; the global ranking weights decide how relevance and PageRank combine. A term weight must be between 0 and 1.

`src/feed/rankingCriteria.ts` defines the scores for relevance, novelty, recency, title-mention PageRank, source quality and user interests. Relevancy blends normalized BM25 (`0.70`), clinical-context cues (`0.20`) and evidence-language cues (`0.10`), then applies a context-sensitive off-topic metadata penalty (up to `0.70`, reduced when clinical-context cues are present). Context and evidence cues are text signals only; they do not prove clinical validity or independently verify a publisher. This penalty replaces the previous hard rejection; its default is an initial heuristic evaluated against the current labeled filter corpus and should be recalibrated as that corpus grows. Source-quality defaults are core journal/journal `1.0`, institution `0.85`, news `0.6`, blog `0.3` and other `0.2`; these are initial heuristics, not external quality ratings. Region selection and cross-feed duplicate removal happen before scoring rather than acting as score multipliers.

The ranked-articles response also carries a separate medical-news classification and does not replace the six-factor ranking. `src/feed/medicalTermIndex.ts` groups canonical concepts and aliases into disease/disorder, treatment, drug, trial, research, diagnostics, public-health, technology, device, epidemiology and organization maps. The Aho-Corasick matcher returns normalized offsets; the persistent inverted index records each concept's frequency and positions in title, summary, body and combined metadata for the whole stored medical corpus. `src/feed/medicalNewsClassifier.ts` is an explainable rule-based baseline that returns a 0–100 score, a category, and Accept/Review/Reject. The configured cutoffs are 75 and 50; uncertain candidates that pass the existing medical-relevance threshold are generally kept for Review, while celebrity personal-health stories can be rejected when research evidence is weak. The UI shows the decision and score on ranked cards. These scores are heuristic, not validated probabilities or a trained ML model. Category inference for legacy vocabulary is also heuristic; the category maps do not imply that every term was manually curated.

The roadmap's external NLP/semantic phases are not enabled: there is no spaCy service, medical embedding model, or trained multi-class model in this TypeScript app. The available local Python is 3.15.3, outside SciSpaCy's currently declared Python 3.9–3.12 range. The current feedback corpus is not a sufficiently large, independently labeled dataset for model training. UMLS is not imported; it requires licensed access and authorized credentials. Existing SNOMED CT and ICD-11 exact terminology mappings remain separate from classification and do not provide semantic NLP.

An optional local medical dataset can still be imported into the same SQLite vocabulary and reference feed:

```sh
npm run dataset:import
```

The importer reads `medical_terms.db` from the default `Dataset` folder or `MEDICAL_DATASET_DIR`, and merges its terms without deleting the automatic MeSH vocabulary. The glossary remains available in its own feed but is excluded from mixed news and ranked article results. This optional local import still requires the source database to be present.

This runs locally on the laptop, not as a public website. It will not refresh feeds while the laptop or server is off. To use it from other devices or while this laptop is off, the app needs to be deployed to an always-on server.

## How the code is built (v2)

| Rule | Enforced by |
| --- | --- |
| Every function that can fail returns `Result<T, AppError>`; one error type for the whole app (`src/core/errors.ts`) | TypeScript |
| Production code forbids `try`, `catch`, `throw`, `.catch()` and `Promise.reject()`; failure examples in tests may deliberately reject | ESLint (`npm run lint`) |
| Throwing built-ins (JSON.parse, node:sqlite, fs, fetch) are called only through `capture()` (`src/core/capture.ts`) | ESLint + review |
| No `any`, no `as` casts, no `!`; outside data is checked by guards (`src/core/guards.ts`) | ESLint + TypeScript strict flags |
| Every `switch` over a union handles every case (`assertNever`) | TypeScript + ESLint |
| Feed refresh, polling and the page are Symlab FSM machines (`src/feed/feedMachine.ts`, `src/feed/poller.ts`, `src/ui/pageMachine.ts`) | Tests |
| Twelve guarantees, one test file each (`tests/guarantees/`) | `npm test` |

Run everything CI runs: `npm run check`.
GitHub Actions runs this check on Windows, Linux, and macOS with the minimum supported Node.js release (22.13.0) and Node.js 24. A green check confirms this repository's automated guarantees on those tested combinations; it cannot promise behavior on every possible operating system, Node version, hardware failure, or external service.

## Troubleshooting

- Check `node --version`; it must be `v22.13.0` or newer.
- If port 3000 is already occupied, stop the other app using it and run `npm start` again.
- If dependencies or generated files are missing, run `npm ci` followed by `npm run dev`.

## Classification feedback

The local server can store a verified medical/non-medical correction for an article:

```http
POST /api/articles/{articleId}/classification-feedback
Content-Type: application/json

{"isMedical": true}
```

The article text and metadata are read from SQLite; only the corrected label is submitted.
The server stores the current prediction, corrected label, article ID, and feedback provenance
and relevance confidence in `medical_filter_samples` for later evaluation. Feedback is local
to this SQLite database. After enough verified samples, the server evaluates candidate medical
filter thresholds on a held-out split and applies one only if it improves F1 and stays under the
false-positive ceiling; otherwise it keeps the current threshold.
