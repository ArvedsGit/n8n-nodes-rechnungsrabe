import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IWebhookFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

export const CREDENTIALS = 'rechnungsrabeApi';
export const DEFAULT_BASE_URL = 'https://api.rechnungsrabe.de/v1';

type Ctx = IExecuteFunctions | IHookFunctions | ILoadOptionsFunctions | IWebhookFunctions;

export interface RequestOptions {
	body?: IDataObject | Buffer;
	qs?: IDataObject;
	headers?: IDataObject;
	/** true = body is a file (Buffer), sent as application/octet-stream */
	binaryBody?: boolean;
	/** true = return the raw response (Buffer + headers), e.g. for PDF/XML downloads */
	file?: boolean;
	/** true = return { body, headers } of a JSON answer (e.g. to read "Idempotent-Replayed") */
	withHeaders?: boolean;
	/** API error codes answered as { apiError: code } instead of an error (e.g. ALREADY_SENT handled by the caller) */
	passCodes?: string[];
	itemIndex?: number;
}

export interface FileResponse {
	body: Buffer;
	headers: Record<string, string>;
}

/** Base URL from the credentials; only https, so the API key never travels unencrypted (security review 11.12.2026). */
export async function baseUrl(ctx: Ctx): Promise<string> {
	const c = await ctx.getCredentials(CREDENTIALS);
	return checkedBaseUrl(c.baseUrl as string | undefined);
}

export function checkedBaseUrl(raw: string | undefined): string {
	const u = ((raw || DEFAULT_BASE_URL) as string).trim().replace(/\/+$/, '');
	if (!/^https:\/\/[^/\s]+/i.test(u)) {
		throw new Error('Rechnungsrabe: the Base URL must start with https:// (the API key is never sent unencrypted).');
	}
	return u;
}

/** One API call with the stored API key. API errors become NodeApiError with the findings in the description. */
export async function apiRequest(
	this: Ctx,
	method: IHttpRequestMethods,
	path: string,
	opts: RequestOptions = {},
): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
	const request: IHttpRequestOptions = {
		method,
		url: `${await baseUrl(this)}${path}`,
		qs: opts.qs,
		headers: { 'User-Agent': 'n8n-nodes-rechnungsrabe', ...(opts.headers ?? {}) },
		json: !opts.binaryBody && !opts.file,
	};
	if (opts.body !== undefined) {
		request.body = opts.body;
		if (opts.binaryBody) {
			request.headers = { ...request.headers, 'Content-Type': 'application/octet-stream' };
		} else if (opts.file) {
			// JSON request, file response (e.g. POST /invoices/preview)
			request.body = JSON.stringify(opts.body);
			request.headers = { ...request.headers, 'Content-Type': 'application/json' };
		}
	}
	if (opts.file) {
		request.encoding = 'arraybuffer';
		request.returnFullResponse = true;
	}
	if (opts.withHeaders) request.returnFullResponse = true;
	try {
		const res = await this.helpers.httpRequestWithAuthentication.call(this, CREDENTIALS, request);
		if (opts.withHeaders && !opts.file) {
			const full = res as { body: unknown; headers?: Record<string, string> };
			return { body: full.body, headers: full.headers ?? {} };
		}
		if (opts.file) {
			const full = res as { body: ArrayBuffer | Buffer; headers: Record<string, string> };
			return { body: Buffer.from(full.body as ArrayBuffer), headers: full.headers } as FileResponse;
		}
		if (opts.binaryBody && (typeof res === 'string' || Buffer.isBuffer(res))) {
			return JSON.parse(res.toString());
		}
		return res;
	} catch (error) {
		const converted = toNodeApiError(this, error, opts.itemIndex);
		const code = apiErrorCode(converted);
		if (code !== undefined && opts.passCodes?.includes(code)) return { apiError: code };
		throw converted;
	}
}

/** Problem details of the API (application/problem+json) as readable text, with fix links per rule. */
export function describeProblem(problem: unknown): { message?: string; description?: string } {
	const p = parseMaybe(problem) as
		| { detail?: string; code?: string; issues?: Array<Record<string, string>> }
		| undefined;
	if (!p || typeof p !== 'object') return {};
	const lines = (p.issues ?? []).slice(0, 30).map((i) => {
		const where = i.path ? `${i.path}: ` : '';
		const rule = i.rule ? ` [${i.rule}]` : '';
		const help = i.helpUrl ? ` → ${i.helpUrl}` : '';
		return `• ${where}${i.message}${rule}${help}`;
	});
	return {
		message: p.detail ? `${p.detail}${p.code ? ` (${p.code})` : ''}` : undefined,
		description: lines.length ? lines.join('\n') : undefined,
	};
}

function parseMaybe(v: unknown): unknown {
	if (Buffer.isBuffer(v)) v = v.toString('utf8');
	if (v instanceof ArrayBuffer) v = Buffer.from(v).toString('utf8');
	if (typeof v === 'string') {
		try {
			return JSON.parse(v);
		} catch {
			return undefined;
		}
	}
	return v;
}

function toNodeApiError(ctx: Ctx, error: unknown, itemIndex?: number): NodeApiError {
	const e = error as {
		response?: { data?: unknown; body?: unknown };
		cause?: { response?: { data?: unknown } };
		context?: { data?: unknown };
	};
	const data = e?.response?.data ?? e?.response?.body ?? e?.cause?.response?.data ?? e?.context?.data;
	const { message, description } = describeProblem(data);
	// the API's error code (e.g. ALREADY_SENT), for callers that handle one code themselves
	const code = typeof (data as { code?: unknown } | null | undefined)?.code === 'string' ? (data as { code: string }).code : undefined;
	// httpRequestWithAuthentication already throws a NodeApiError, and wrapping it again
	// returns that same object unchanged: put our readable text on it directly.
	if (error instanceof NodeApiError) {
		if (message) error.message = message;
		if (description) error.description = description;
		if (itemIndex !== undefined) error.context = { ...error.context, itemIndex };
		return Object.assign(error, { apiCode: code });
	}
	return Object.assign(new NodeApiError(ctx.getNode(), error as JsonObject, {
		...(message ? { message } : {}),
		...(description ? { description } : {}),
		...(itemIndex !== undefined ? { itemIndex } : {}),
	}), { apiCode: code });
}

/** The API error code of an error thrown by apiRequest (e.g. "ALREADY_SENT"), or undefined. */
export function apiErrorCode(error: unknown): string | undefined {
	const c = (error as { apiCode?: unknown } | null | undefined)?.apiCode;
	return typeof c === 'string' ? c : undefined;
}

/**
 * The items of a list answer ({ data: [...], hasMore }). A missing or broken list is an error, never an empty list:
 * a second page with only {"hasMore": true} ended the search with half the customers as success (review round 2, 4-F18).
 * Every list of the API states "hasMore" as true/false: a page without it is broken too – a missing "hasMore" read as
 * "last page" passed half the list on as success (review round 4, 4-F07).
 */
export function listPage(ctx: Ctx, res: unknown, itemIndex?: number): IDataObject[] {
	const r = res as { data?: unknown; hasMore?: unknown } | null | undefined;
	const items = r?.data;
	// every list entry of these lists (invoices, received invoices, webhooks) has an id: {} or an entry without one
	// was passed on as a hit (review round 6, 4-F07)
	const broken = !Array.isArray(items) || items.some((x) => typeof x !== 'object' || x === null || Array.isArray(x) || !hasId(x))
		|| typeof r?.hasMore !== 'boolean'
		|| (r?.hasMore === true && items.length === 0);
	if (broken) {
		throw incompleteList(ctx, 'The answer has no valid "data" list (every entry an object with an "id") or no "hasMore" true/false (or "hasMore" without further items). No partial result is passed on.', itemIndex);
	}
	return items as IDataObject[];
}

/** A list entry with a non-empty text id (the resource id every list of the API returns). */
function hasId(x: object): boolean {
	const id = (x as { id?: unknown }).id;
	return typeof id === 'string' && id.trim() !== '';
}

function incompleteList(ctx: Ctx, description: string, itemIndex?: number): NodeApiError {
	return new NodeApiError(ctx.getNode(), { message: 'invalid list response' } as JsonObject, {
		message: 'The Rechnungsrabe API returned an incomplete list. Please run the step again.',
		description,
		...(itemIndex !== undefined ? { itemIndex } : {}),
	});
}

/** All pages of GET /invoices or /received (cursor "before" = createdAt, "beforeId" = id of the last item). */
export async function apiRequestAll(
	this: IExecuteFunctions,
	path: string,
	qs: IDataObject,
	limit: number | undefined,
	itemIndex: number,
): Promise<IDataObject[]> {
	const out: IDataObject[] = [];
	let before: string | undefined;
	let beforeId: string | undefined;
	for (;;) {
		const pageSize = limit === undefined ? 100 : Math.min(100, limit - out.length);
		const res = (await apiRequest.call(this, 'GET', path, {
			qs: { ...qs, limit: pageSize, ...(before ? { before } : {}), ...(before && beforeId ? { beforeId } : {}) },
			itemIndex,
		})) as { data?: unknown; hasMore?: unknown };
		const page = listPage(this, res, itemIndex);
		out.push(...page);
		if (!res.hasMore || page.length === 0 || (limit !== undefined && out.length >= limit)) break;
		// more pages follow: the cursor of the last item must be complete and move on – without a timestamp the loop
		// stopped and passed half the list on as success (review round 2, finding 43); the same cursor again never ends
		const last = page[page.length - 1];
		const nextBefore = last.createdAt ?? last.receivedAt;
		// the id breaks ties of equal timestamps at a page border
		const nextId = last.id;
		if (typeof nextBefore !== 'string' || nextBefore === '' || typeof nextId !== 'string' || nextId === '') {
			throw incompleteList(this, 'The last item of a page has no timestamp or id to continue from. No partial result is passed on.', itemIndex);
		}
		if (nextBefore === before && nextId === beforeId) {
			throw incompleteList(this, 'The next page starts where the last one started. No partial result is passed on.', itemIndex);
		}
		before = nextBefore;
		beforeId = nextId;
	}
	return limit === undefined ? out : out.slice(0, limit);
}

// ---------------------------------------------------------------------------------------------
// Invoice JSON from the node's fields
// ---------------------------------------------------------------------------------------------

/** Amounts go to the API as text with a dot ("1234.5"), never as a JS number with float noise. */
export function amount(v: unknown): string | undefined {
	if (v === undefined || v === null || v === '') return undefined;
	if (typeof v === 'number') {
		if (!Number.isFinite(v)) throw new Error(`Invalid number: ${v}`);
		// 15 significant digits drop float noise from expressions (0.1 + 0.2 → "0.3")
		const n = Number(v.toPrecision(15));
		const s = String(n);
		return /e/i.test(s) ? n.toFixed(10).replace(/\.?0+$/, '') : s;
	}
	return String(v).trim();
}

/** Today in Germany as YYYY-MM-DD (the API needs an issue date; empty field = today). */
export function todayBerlin(now = new Date()): string {
	return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(now);
}

/** ISO timestamp with a zone ("…T22:30:00Z", "…T00:00:00.000+01:00"): date, hour, minute, second, zone. */
const INSTANT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i;

/** Date with an optional clock time but no zone ("2026-04-30", "2026-04-30T10:15", "2026-04-30 10:15:00"). */
const LOCAL = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?)?$/;

/** Is hh:mm[:ss] a clock time (00:00–23:59:59)? */
function realTime(hh: string, mm: string, ss: string | undefined): boolean {
	return Number(hh) < 24 && Number(mm) < 60 && (ss === undefined || Number(ss) < 60);
}

/** Is the zone "Z" or an offset within ±14:00 with minutes below 60? */
function realZone(zone: string): boolean {
	if (zone.toUpperCase() === 'Z') return true;
	const h = Number(zone.slice(1, 3)), mi = zone.length > 3 ? Number(zone.slice(-2)) : 0;
	return mi < 60 && h * 60 + mi <= 14 * 60;
}

/** Is "YYYY-MM-DD" a day of the calendar (no 31 April, no 29 February outside leap years)? */
function realDay(d: string): boolean {
	const y = Number(d.slice(0, 4)), mo = Number(d.slice(5, 7)), dd = Number(d.slice(8, 10));
	const x = new Date(Date.UTC(y, mo - 1, dd));
	return x.getUTCFullYear() === y && x.getUTCMonth() === mo - 1 && x.getUTCDate() === dd;
}

/**
 * Calendar day for the API. Plain dates stay. A point in time with a zone (from an earlier step, e.g. Stripe
 * "2026-03-31T22:30:00Z") is the day in Germany ("2026-04-01") – its date prefix was the UTC day (review round 4, 4-F10).
 * Local midnight with an offset ("2027-01-15T00:00:00.000+01:00", n8n date picker in any workflow time zone) is the
 * picked calendar day and keeps it. Text without a zone keeps its date; anything else goes to the API unchanged.
 */
export function day(v: unknown): string | undefined {
	if (v === undefined || v === null || v === '') return undefined;
	if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : todayBerlin(v);
	const s = String(v).trim();
	const t = INSTANT.exec(s);
	if (t) {
		const [, date, hh, mm, ss, zone] = t;
		// an impossible calendar day ("2026-04-31") goes to the API as typed and is refused there as a field error;
		// Date.parse rolled it over to 1 May (review round 4, finding G13)
		if (!realDay(date)) return s;
		// a broken clock time or offset ("+99:99") goes to the API as typed and is refused there; the midnight rule kept
		// the date of any offset (review round 5, 4-F08)
		if (!realTime(hh, mm, ss) || !realZone(zone)) return s;
		if (hh === '00' && mm === '00' && (ss === undefined || ss === '00')) return date;
		const z = zone.toUpperCase() === 'Z' ? 'Z' : `${zone.slice(0, 3)}:${zone.length > 3 ? zone.slice(-2) : '00'}`;
		const ms = Date.parse(`${date}T${hh}:${mm}:${ss ?? '00'}${z}`);
		return Number.isNaN(ms) ? s : todayBerlin(new Date(ms));
	}
	// only a whole local date-time keeps its date; "2026-04-30Tkaputt" kept "2026-04-30" (review round 5, 4-F08)
	const m = LOCAL.exec(s);
	return m && realTime(m[2] ?? '00', m[3] ?? '00', m[4]) ? m[1] : s;
}

function clean<T extends IDataObject>(o: T): T {
	for (const k of Object.keys(o)) {
		const v = o[k];
		if (v === undefined || v === '' || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0)) {
			delete o[k];
		}
	}
	return o;
}

export interface InvoiceFields {
	number: string;
	issueDate?: string;
	dueDate?: string;
	type?: string;
	buyerName: string;
	buyerEmail?: string;
	buyerVatId?: string;
	buyerStreet?: string;
	buyerPostcode?: string;
	buyerCity?: string;
	buyerCountry?: string;
	buyerReference?: string;
	lines: IDataObject[];
	additional: IDataObject;
}

const LINE_TEXT = ['name', 'description', 'sku', 'unit', 'vatCategory', 'vatExemptionReason', 'note', 'discountReason'];
const LINE_AMOUNT = ['quantity', 'unitPrice', 'vatRate', 'discount'];

/** Builds the POST /invoices body (docs: rechnungsrabe.de/api) from the simple field mode. */
export function invoiceFromFields(f: InvoiceFields): IDataObject {
	const a = f.additional ?? {};
	const lines = (f.lines ?? []).map((l) => {
		const line: IDataObject = {};
		for (const k of LINE_TEXT) if (l[k] !== undefined && l[k] !== '') line[k] = String(l[k]);
		for (const k of LINE_AMOUNT) {
			const v = amount(l[k]);
			if (v !== undefined) line[k] = v;
		}
		return line;
	});
	const address = clean({
		line1: f.buyerStreet,
		postcode: f.buyerPostcode,
		city: f.buyerCity,
		country: f.buyerCountry ? String(f.buyerCountry).toUpperCase() : undefined,
		line2: a.buyerAddressLine2 as string | undefined,
	});
	const contact = clean({
		name: a.buyerContactName as string | undefined,
		phone: a.buyerContactPhone as string | undefined,
		email: a.buyerContactEmail as string | undefined,
	});
	const buyer = clean({
		name: f.buyerName,
		email: f.buyerEmail,
		vatId: f.buyerVatId,
		id: a.buyerId as string | undefined,
		address,
		contact,
	});
	const notes = typeof a.notes === 'string' && a.notes.trim() ? a.notes.split(/\n+/).map((s) => s.trim()).filter(Boolean) : undefined;
	const body: IDataObject = clean({
		number: f.number,
		type: f.type,
		// empty = the API dates the invoice (today in Berlin, when it is created): a date filled in here changed the body
		// of a retry after midnight and the Idempotency-Key refused it (review round 7, 4-F08)
		issueDate: day(f.issueDate),
		dueDate: day(f.dueDate),
		deliveryDate: day(a.deliveryDate),
		currency: a.currency as string | undefined,
		language: a.language as string | undefined,
		format: a.format as string | undefined,
		buyerReference: f.buyerReference,
		orderReference: a.orderReference as string | undefined,
		contractReference: a.contractReference as string | undefined,
		externalId: a.externalId as string | undefined,
		paymentTerms: a.paymentTerms as string | undefined,
		skonto: a.skonto as string | undefined,
		prepaidAmount: amount(a.prepaidAmount),
		notes,
		buyer,
		lines,
	});
	if (a.periodStart || a.periodEnd) body.period = clean({ start: day(a.periodStart), end: day(a.periodEnd) });
	if (a.precedingNumber) body.precedingInvoice = clean({ number: a.precedingNumber as string, issueDate: day(a.precedingIssueDate) });
	if (a.template) body.design = { template: a.template as string };
	return body;
}

// ---------------------------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------------------------

export const WEBHOOK_EVENTS = [
	{ name: 'Invoice Created', value: 'invoice.created', description: 'An e-invoice was created through the API' },
	{ name: 'Invoice Sent', value: 'invoice.sent', description: 'An e-invoice was sent (e-mail accepted or Peppol accepted)' },
	{ name: 'Delivery Status Changed', value: 'invoice.delivery_updated', description: 'Peppol delivery confirmed or failed' },
	{ name: 'Invoice Voided', value: 'invoice.voided', description: 'An invoice was cancelled in full (credit notes) or replaced by a corrected invoice' },
	{ name: 'Reminder Sent', value: 'invoice.reminder_sent', description: 'A payment reminder or dunning letter (stage 1–3) was sent for an overdue invoice' },
	{ name: 'Invoice Received', value: 'received.created', description: 'An incoming e-invoice was received, read and checked' },
	{ name: 'Payment Received', value: 'payment.received', description: 'A payment was recorded: matched from the bank account or reported via the API' },
];

/** Header "Rechnungsrabe-Signature: t=<s>,v1=<hex HMAC-SHA256 of `t.body`>"; at most 5 minutes old. */
export function verifySignature(secret: string, header: string | undefined, body: string, nowSec: number, toleranceSec = 300): boolean {
	if (!header) return false;
	const parts: Record<string, string> = {};
	for (const p of header.split(',')) {
		const i = p.indexOf('=');
		if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
	}
	const ts = Number(parts.t);
	if (!Number.isInteger(ts) || !parts.v1 || Math.abs(nowSec - ts) > toleranceSec) return false;
	const expected = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
	const a = Buffer.from(expected);
	const b = Buffer.from(parts.v1);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** POST /customers body from the node fields (address only when a part of it is filled in). */
export function customerBody(name: string, a: IDataObject): IDataObject {
	const str = (k: string) => (typeof a[k] === 'string' && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
	const address = clean({ line1: str('street'), postcode: str('postcode'), city: str('city') } as IDataObject);
	const hasAddress = Object.keys(address).length > 0;
	return clean({
		name,
		number: str('number'),
		email: str('email'),
		vatId: str('vatId'),
		...(hasAddress ? { address: { ...address, country: (str('country') ?? 'DE').toUpperCase() } } : {}),
		buyerReference: str('buyerReference'),
		language: str('language'),
		externalId: str('externalId'),
	} as IDataObject);
}

/** POST /products body from the node fields (amounts as text). */
export function productBody(name: string, a: IDataObject): IDataObject {
	const str = (k: string) => (typeof a[k] === 'string' && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
	return clean({
		name,
		sku: str('sku'),
		unitPrice: amount(a.unitPrice),
		unit: str('unit'),
		vatRate: amount(a.vatRate),
		// 0 % needs its category (review test 11, finding F04)
		vatCategory: str('vatCategory'),
		vatExemptionReason: str('vatExemptionReason'),
		description: str('description'),
		externalId: str('externalId'),
	} as IDataObject);
}

/**
 * Idempotency-Key of a payment from its reference: a reference with spaces or umlauts is no valid header, it becomes
 * "ref-" + a stable hash, so the same reference still records the payment once (review test 11, finding F03).
 */
export function paymentKey(reference: string): string | undefined {
	const r = reference.trim();
	if (!r) return undefined;
	if (/^[\x21-\x7e]{1,200}$/.test(r)) return r;
	const fnv = (seed: number) => {
		let h = seed >>> 0;
		for (let i = 0; i < r.length; i++) {
			h ^= r.charCodeAt(i);
			h = Math.imul(h, 0x01000193) >>> 0;
		}
		return h.toString(16).padStart(8, '0');
	};
	return `ref-${fnv(0x811c9dc5)}${fnv(0x01000193)}-${r.length}`;
}

/**
 * Marker of the webhooks this node creates, derived from the node's own webhook address: stored in the description, it
 * proves that a hook on this address was made by the n8n node. A hook set up by hand on the same address has no
 * marker and is never removed or replaced (review round 7, finding G12).
 */
export function hookMarker(url: string): string {
	return `[n8n-node ${createHash('sha256').update(url).digest('hex').slice(0, 16)}]`;
}

/** Description of a webhook made by the node: name of the workflow (cut), then the marker (always complete, ≤ 200). */
export function hookDescription(workflowName: string, url: string): string {
	const marker = hookMarker(url);
	const name = `n8n: ${workflowName}`.slice(0, 200 - marker.length - 1).trimEnd();
	return `${name} ${marker}`;
}
