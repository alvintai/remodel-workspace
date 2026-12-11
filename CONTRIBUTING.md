# Contributing to Remodel Workspace

## Report an issue

Include the workflow or screen, steps to reproduce, what happened, and what you expected. For import bugs, attach a small synthetic file or paste a redacted excerpt that reproduces the problem. Keep customer details, private source documents, and credentials out of public issues and pull requests.

## Develop locally

Use Node.js 24 and follow the [local setup instructions](README.md#run-locally). Run `node --test` before submitting a change. For browser changes, reproduce the affected workflow with synthetic records and describe what you verified.

Keep proposed imports separate from approved records. When changing payments, amendments, or import reconciliation, verify that replaying a request preserves ledger totals and approved history.
