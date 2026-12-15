# Changelog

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
