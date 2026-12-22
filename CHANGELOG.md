# Changelog

## 0.3.7

- Remaining German wording is now English: the product Unit field ("UN/ECE code (C62 piece, HUR hour, …) or a unit word such as \"piece\" or \"hour\""), the Find Unit Code action and its placeholder, and the comments in all icon files.
- WEBHOOK_URL with a port other than 443 is rejected on purpose (the Rechnungsrabe API only delivers webhooks to public HTTPS addresses on the default port, as protection against server-side request forgery). The error message now says so.

## 0.3.6

- All messages and code comments are in English: the trigger now says "Rechnungsrabe returned incomplete registration data (webhook ID or secret missing). Please try activating again." and "Please set WEBHOOK_URL to a valid public HTTPS address for n8n."

## 0.3.5

- Updated the build CLI to `@n8n/node-cli` 1.6.4 and tested against `n8n-workflow` 3.6.2.
- Invalid clock times and time zone offsets are passed to the API for validation instead of silently turning into a valid invoice date.
- The trigger rejects incomplete webhook registrations and asks you to retry activation if the webhook ID or secret is missing.
- Create/check/preview invoice: an empty issue date is no longer filled with today by the node; the API dates the invoice (today in Berlin). A retry after midnight with the same Idempotency-Key now gets the stored invoice instead of `IDEMPOTENCY_KEY_REUSED`.
- Trigger: when the answer of an earlier activation was lost (the webhook exists, but n8n has no id/secret), activating again replaces this node's own webhook (same address, new secret) instead of failing with `WEBHOOK_DUPLICATE`. Webhooks of other workflows (other addresses) are never touched. Only a webhook the node made itself (marker in its description) is replaced; a webhook set up by hand on the same address stays unchanged and the activation stops with a conflict.
- "Get many" and the trigger: a list entry without an id (e.g. `{}`) is now an "incomplete list" error instead of being returned as an item.

## 0.3.4

- README and package description: Rechnungsrabe is also a HubSpot app.

- "Get many": a page that says more items follow but whose last item has no timestamp or id, or that repeats the previous cursor, now stops with "incomplete list" instead of returning part of the list as success.
- Dates: a point in time with a time zone from an earlier step (e.g. `2026-03-31T22:30:00Z`) is sent as the day in Germany (`2026-04-01`), not as its UTC date.
- Create + send: when the API returns the stored answer of an earlier run (same Idempotency-Key), the node reads the invoice's current state and sends only if it is still "created"; "already sent" returns the invoice instead of failing the step.
- "Get many" and the trigger: a list answer without "hasMore" true/false is now an "incomplete list" error instead of being taken as the last page.

## 0.3.3

- Same content as 0.3.2, which was tagged but never reached npm (publish workflow fix).

## 0.3.2 (not published)

- Trigger: removing a webhook no longer swallows errors. Only "not found" (404, already removed) is ignored; any other error (auth, 5xx, network) is shown in n8n, and no second webhook is registered while the old one may still exist.
- VAT rate is required on invoice lines and products (no silent default of 19 %); an empty rate is allowed only for lines that use a saved product.
- Publish workflow: build and tests run without npm publish rights; actions pinned.

## 0.3.1

- Errors from the API show their readable message and every finding (path, rule, help link) directly in n8n, instead of the generic "Your request is invalid".
- Trigger: "Output" is marked as required (it always has a value; clears the n8n scanner warning).
- Base URL in the credential must start with https:// (the API key is never sent unencrypted).

## 0.3.0

- E-invoice: Preview (draft PDF marked VORSCHAU, nothing saved or counted).
- New resource Recurring Invoice: create (schedule + invoice template), get, get many, pause, resume, end, run now.

## 0.2.0

- Customer and Product resources (create, get, get many, delete).
- E-invoice: Record Payment, Cancel (credit note 381), Send Reminder; invoice number optional (number series).

## 0.1.0

- First version: Rechnungsrabe node (e-invoices, files, received invoices, lookups) and Rechnungsrabe Trigger.
