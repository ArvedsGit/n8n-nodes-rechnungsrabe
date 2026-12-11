# Changelog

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
