# Remodel Workspace

This local development app helps homeowners manage remodel decisions, contracts, budgets, and evidence. It includes project setup, room-based checklist suggestions, decision and milestone history, budget revisions, costs, and settled payments and refunds.

## Run locally

Use Node.js 24 or newer. No Node package installation is required. DOCX extraction uses Python 3. PDF text and scan/image OCR use Apple PDFKit and Vision through clang from the macOS Command Line Tools.

```sh
node --test
node server.mjs
```

Open [Remodel Workspace](http://127.0.0.1:4173). The first screen creates a project. SQLite data is stored in `data/workspace.sqlite` by default. Set `PORT` to change the port or `REMODEL_DB` to use another database file.

This development environment binds to loopback and assigns the session a local owner identity. Use synthetic data here. Real projects require authenticated identity, deployment privacy controls, and backup and restore verification.

## Review agreements and amendments

1. Open Sources and upload a PDF, DOCX, PNG, JPEG, or UTF-8 text document. The local worker extracts text and proposes values for common labeled clauses. A source accepts up to 25 MB, with a 75-page limit for PDFs. Upload a new version to compare it with the last extracted version.
2. Open the evidence and compare the proposed values with the excerpts. Enter or edit the contract terms and payment schedule. Save the draft while terms are pending, or confirm the original baseline. Enter missing terms manually when extraction fails. The original file remains available.
3. Use Timeline to verify contract milestone events, and Money to post settled payments against the package or an individual schedule line. Verifying a milestone updates payment eligibility independently of paid cash.
4. Add an amendment under the confirmed package. Review proposed cost and timing separately before approval. Approved changes update the current commitment and explicitly selected milestone dates. Use a superseding amendment to replace a prior approval or price an approved change with pending pricing.

Evidence bytes and metadata are stored in the local SQLite database. Document extraction runs locally. The parser proposes common labeled clauses and leaves complex language for review. Separate prerequisite records for compound payment triggers and clause-level extraction quality gates remain open.

## Catch up from existing records

Open **Sources** and scroll to **Historical imports**.

- **CSV and XLSX**. Choose a tab, header, and row range. Review and edit the proposed mapping, preview totals and exclusions, then stage the rows. Confirm a paid date and classify each row before posting. Reconcile a contract deposit to its contract cost or schedule line. For a refundable standalone deposit, enter the expected recovery to see the difference between paid cash and final forecast. Compatible paid rows can be previewed and accepted together. For revised workbooks, use **Upload new version** on the original import if the filename has changed.
- **WhatsApp**. Upload an exported TXT file or paste a timestamped transcript. Use the same conversation name, date order, and time zone for overlapping exports. Review matched and new messages, confirm decision outcomes when appropriate, and link payment or scope claims to project records for investigation. The source keeps message timestamps and line spans.
- **Design exports**. Upload a PDF or PPTX to review document excerpts without connecting Google. File uploads are limited to 25 MB. XLSX and Google Sheets support up to 20 tabs, 5,000 rows and 100 columns per tab. PPTX uses text from up to 150 slides.

### Enable native Google snapshots

1. Create a Google Cloud OAuth **Web application** client. Enable the Docs, Slides, and Sheets APIs. Configure the consent screen and add your test account if the client is in testing. Register the precise local origin you open in the browser, such as `http://127.0.0.1:4173`. For localhost-based testing, follow Google's localhost origin guidance. [Google OAuth web setup](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid)
2. Start the server with `REMODEL_GOOGLE_CLIENT_ID='your-web-client-id.apps.googleusercontent.com' node server.mjs`. The web client ID is public configuration. No client secret is needed for this browser token flow.
3. Choose **Import Google file**, paste the native file link and authorize the requested read-only scope for its file type. The scope covers that file type in the account. The app fetches the selected ID and stores an independent snapshot. It does not persist access tokens. To refresh a source, choose **Capture latest Google version** and authorize again. Native Sheets snapshots use the same column mapping workflow as local spreadsheets.

The adapter tests use synthetic Google API responses. Live Google authorization is deferred. Some formatting and embedded objects are available only in the source file.

## Product decisions

- The first public release is US-only. This build stores USD and a project time zone.
- The household editor invitation decision is deferred.
- In-app alerts suffice for the pilot. Email is outside the pilot scope.

## Delivery

- Manual workspace started. Remaining work includes deployed authentication and permission tests, planned cash, obligation and payment matching, dependencies, and richer decision and checklist workflows.
- Agreement workflow implemented for the local app. Production identity, encrypted object storage, parser quality measurement, and operational hardening remain open.
- Catch-up imports implemented for mapped spreadsheets, overlapping transcripts, design exports, and versioned Google snapshots. Live Google sign-in verification is deferred.
- Pilot work adds fit, lead-time and dependency alerts, reporting, accessibility verification, and operational hardening.

Tests cover the AT-06 arithmetic fixture using an already revised contract amount, stale edits, repeat settlement commands, project-scoped cost references, milestone verification without a payment, refunds, restart persistence, agreement import replay and versioning, frozen baseline confirmation, payment eligibility, and atomic amendment approval and supersession. The full release acceptance tests remain open.
