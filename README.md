# n8n-nodes-rechnungsrabe

n8n community nodes for [Rechnungsrabe](https://rechnungsrabe.de): create, validate, send and receive German
e-invoices (ZUGFeRD / Factur-X, XRechnung 3.0, Peppol) – compliant with EN 16931 and the German e-invoicing
mandate (B2B from 2027).

Rechnungsrabe is also a **HubSpot app**: it turns HubSpot invoices into ZUGFeRD and XRechnung, validates every
invoice with the official KoSIT validator and sends it by e-mail or Peppol, right from HubSpot. See
[rechnungsrabe.de](https://rechnungsrabe.de).

## Nodes

**Rechnungsrabe** (action node)

| Resource | Operations |
|---|---|
| E-Invoice | Create (optionally send right away, PDF/XML as binary), Check (dry run, free), Preview (draft PDF), Send (automatic: Peppol if reachable, else e-mail), Record Payment, Cancel (credit note), Send Reminder, Get, Get Many, Download File |
| Recurring Invoice | Create (weekly/monthly/quarterly/yearly schedule), Get, Get Many, Pause, Resume, End, Run Now |
| Customer / Product | Create, Get, Get Many, Delete |
| E-Invoice File | Validate (official KoSIT rules, every finding explained with a link on how to fix it), Read (all data of a received e-invoice as JSON), Convert (ZUGFeRD ↔ XRechnung, readable PDF) |
| Received Invoice | Get, Get Many, Download File |
| Lookup | Check VAT ID (EU VIES), Check Leitweg-ID, Check Peppol Reachability, Find Unit Code |

**Rechnungsrabe Trigger** – starts a workflow instantly when an e-invoice is created or sent, its Peppol delivery
status changes, an invoice is received (read and checked), or a payment is matched. Events are signed
(HMAC-SHA256); forged calls are ignored.

## Credentials

Create an API key on [rechnungsrabe.de/konto](https://rechnungsrabe.de/konto) (or in the Rechnungsrabe app for
HubSpot). Test keys (`rr_test_…`) work in the sandbox: test invoices are kept for 7 days, sending is only
simulated, nothing counts, and triggers get only sandbox events. Use a live key (`rr_live_…`) for real invoices.

The trigger needs an n8n instance reachable over HTTPS from the internet (set `WEBHOOK_URL`).

## Templates

Importable workflows in [`templates/`](templates/): Stripe invoice paid → e-invoice sent, received invoice by
e-mail → read and validate → file or report back, received e-invoice → Slack.

## Development

```bash
npm ci
npm run lint && npm run build && npm test
```

API reference: https://rechnungsrabe.de/api (OpenAPI: https://rechnungsrabe.de/api/openapi.json).

## License

MIT
