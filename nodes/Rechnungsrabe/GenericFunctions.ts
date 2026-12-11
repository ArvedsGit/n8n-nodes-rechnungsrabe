import { createHmac, timingSafeEqual } from 'crypto';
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
	try {
		const res = await this.helpers.httpRequestWithAuthentication.call(this, CREDENTIALS, request);
		if (opts.file) {
			const full = res as { body: ArrayBuffer | Buffer; headers: Record<string, string> };
			return { body: Buffer.from(full.body as ArrayBuffer), headers: full.headers } as FileResponse;
		}
		if (opts.binaryBody && (typeof res === 'string' || Buffer.isBuffer(res))) {
			return JSON.parse(res.toString());
		}
		return res;
	} catch (error) {
		throw toNodeApiError(this, error, opts.itemIndex);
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
	// httpRequestWithAuthentication already throws a NodeApiError, and wrapping it again
	// returns that same object unchanged: put our readable text on it directly.
	if (error instanceof NodeApiError) {
		if (message) error.message = message;
		if (description) error.description = description;
		if (itemIndex !== undefined) error.context = { ...error.context, itemIndex };
		return error;
	}
	return new NodeApiError(ctx.getNode(), error as JsonObject, {
		...(message ? { message } : {}),
		...(description ? { description } : {}),
		...(itemIndex !== undefined ? { itemIndex } : {}),
	});
}

/** All pages of GET /invoices or /received (cursor "before" = createdAt of the last item). */
export async function apiRequestAll(
	this: IExecuteFunctions,
	path: string,
	qs: IDataObject,
	limit: number | undefined,
	itemIndex: number,
): Promise<IDataObject[]> {
	const out: IDataObject[] = [];
	let before: string | undefined;
	for (;;) {
		const pageSize = limit === undefined ? 100 : Math.min(100, limit - out.length);
		const res = (await apiRequest.call(this, 'GET', path, {
			qs: { ...qs, limit: pageSize, ...(before ? { before } : {}) },
			itemIndex,
		})) as { data?: IDataObject[]; hasMore?: boolean };
		const page = res.data ?? [];
		out.push(...page);
		if (!res.hasMore || page.length === 0 || (limit !== undefined && out.length >= limit)) break;
		const last = page[page.length - 1];
		before = (last.createdAt ?? last.receivedAt) as string | undefined;
		if (!before) break;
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

/** "2027-01-15T00:00:00.000+01:00" (n8n date picker) → "2027-01-15"; plain dates stay. */
export function day(v: unknown): string | undefined {
	if (v === undefined || v === null || v === '') return undefined;
	const s = String(v).trim();
	const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
	return m ? m[1] : s;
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
		issueDate: day(f.issueDate) ?? todayBerlin(),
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
		description: str('description'),
		externalId: str('externalId'),
	} as IDataObject);
}
