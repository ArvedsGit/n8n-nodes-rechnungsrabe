/**
 * Runs the built nodes with a small stand-in for n8n's execution context. The HTTP layer is replaced by a fake
 * that records each request and answers like the Rechnungsrabe API (docs/API.md), so the tests check exactly
 * what the node sends and how it turns answers into items, files and errors.
 */
import { createHmac } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import type { IDataObject } from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

import { Rechnungsrabe } from '../nodes/Rechnungsrabe/Rechnungsrabe.node';
import { RechnungsrabeTrigger } from '../nodes/Rechnungsrabe/RechnungsrabeTrigger.node';
import { amount, checkedBaseUrl, day, describeProblem, hookMarker, invoiceFromFields, verifySignature } from '../nodes/Rechnungsrabe/GenericFunctions';

interface Call {
	method: string;
	url: string;
	body?: unknown;
	qs?: IDataObject;
	headers?: IDataObject;
}

type Answer = (c: Call) => unknown;

function context(params: IDataObject, answer: Answer, opts: { binary?: Record<string, Buffer>; staticData?: IDataObject } = {}) {
	const calls: Call[] = [];
	const staticData = opts.staticData ?? {};
	const get = (name: string, fallback?: unknown) => {
		const parts = name.split('.');
		let v: unknown = params;
		for (const p of parts) v = (v as IDataObject | undefined)?.[p];
		return v === undefined ? fallback : v;
	};
	const node = { name: 'Rechnungsrabe', type: 'rechnungsrabe', typeVersion: 1, position: [0, 0], parameters: {} };
	const ctx = {
		calls,
		staticData,
		getInputData: () => [{ json: { orderId: 'o-1' }, binary: opts.binary ? Object.fromEntries(Object.keys(opts.binary).map((k) => [k, { data: '', mimeType: 'application/pdf' }])) : undefined }],
		getNodeParameter: (name: string, _i?: number | string, fallback?: unknown) => get(name, typeof _i === 'string' ? _i : fallback),
		getCredentials: async () => ({ apiKey: 'rr_live_x', baseUrl: 'https://api.example.test/v1/', language: 'de' }),
		getNode: () => node,
		continueOnFail: () => false,
		getWorkflowStaticData: () => staticData,
		getNodeWebhookUrl: () => 'https://n8n.example.org/webhook/abc/webhook',
		getWorkflow: () => ({ id: 'w1', name: 'Stripe → E-Rechnung' }),
		helpers: {
			httpRequestWithAuthentication: async (_cred: string, req: IDataObject) => {
				const c: Call = { method: req.method as string, url: req.url as string, body: req.body, qs: req.qs as IDataObject, headers: req.headers as IDataObject };
				calls.push(c);
				const res = answer(c);
				if (res instanceof Error) throw res;
				// returnFullResponse on a JSON request: { body, headers } like n8n (headers from the answer's __headers)
				if (req.returnFullResponse && req.json) {
					const { __headers, ...body } = (res ?? {}) as IDataObject & { __headers?: Record<string, string> };
					return { body, headers: __headers ?? {}, statusCode: 200 };
				}
				return res;
			},
			assertBinaryData: (_i: number, prop: string) => {
				if (!opts.binary?.[prop]) throw new Error(`no binary ${prop}`);
			},
			getBinaryDataBuffer: async (_i: number, prop: string) => opts.binary![prop],
			prepareBinaryData: async (data: Buffer, fileName: string, mimeType: string) => ({ data: data.toString('base64'), fileName, mimeType }),
			returnJsonArray: (a: IDataObject[]) => a.map((json) => ({ json })),
		},
	};
	return ctx;
}

function httpError(status: number, data: unknown) {
	return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

const invoice = (o: IDataObject = {}) => ({ id: 'inv_1', object: 'invoice', status: 'created', number: 'RE-1', format: 'zugferd', ...o });

describe('helpers', () => {
	it('review round 4, 4-F10: a point in time from an earlier step is the day in Germany, a plain date stays', () => {
		for (const [input, want] of [
			['2026-03-31T22:30:00Z', '2026-04-01'], // summer time: 00:30 in Berlin
			['2026-12-31T23:30:00.000Z', '2027-01-01'], // winter time, year end
			['2026-12-31T23:00:00Z', '2027-01-01'], // exactly Berlin midnight
			['2026-03-31T21:59:59Z', '2026-03-31'],
			['2026-10-25T00:30:00+02:00', '2026-10-25'], // DST end day
			['2027-01-01T06:30:00+0900', '2026-12-31'], // offset without colon
			['2027-01-15T00:00:00.000+01:00', '2027-01-15'], // n8n date picker: picked calendar day
			['2027-01-15T00:00:00+09:00', '2027-01-15'],
			['2027-01-15', '2027-01-15'], // plain date
			['2027-01-15T22:30:00', '2027-01-15'], // no zone: its own date
		] as const) {
			expect(day(input), input).toBe(want);
			if (input.endsWith('Z')) expect(day(new Date(input)), input).toBe(want);
		}
		expect(day('')).toBeUndefined();
	});

	it('review round 4, finding G13: an impossible calendar day is never rolled over to the next month', () => {
		for (const [input, want] of [
			['2026-04-31T12:00:00Z', '2026-04-31T12:00:00Z'], // no 31 April: unchanged, the API refuses it
			['2026-04-31T22:30:00+02:00', '2026-04-31T22:30:00+02:00'],
			['2026-02-30T10:00:00+01:00', '2026-02-30T10:00:00+01:00'],
			['2027-02-29T12:00:00Z', '2027-02-29T12:00:00Z'], // no leap year
			['2028-02-29T12:00:00Z', '2028-02-29'], // leap year
			['2028-02-29T23:30:00Z', '2028-03-01'], // a real day, 00:30 in Berlin on 1 March
		] as const) {
			expect(day(input), input).toBe(want);
		}
	});

	it('review round 5, 4-F08: a broken clock time, offset or rest never becomes a valid day', () => {
		for (const [input, want] of [
			['2026-04-30T00:00:00+99:99', '2026-04-30T00:00:00+99:99'], // offset out of range: unchanged, the API refuses it
			['2026-04-30T00:00:00+01:60', '2026-04-30T00:00:00+01:60'], // offset minutes 60
			['2026-04-30T00:00:00+15:00', '2026-04-30T00:00:00+15:00'], // beyond +14:00
			['2026-04-30T12:00:00-99:00', '2026-04-30T12:00:00-99:00'],
			['2026-04-30T24:00:00Z', '2026-04-30T24:00:00Z'], // hour 24
			['2026-04-30T12:60:00Z', '2026-04-30T12:60:00Z'], // minute 60
			['2026-04-30T12:00:60+02:00', '2026-04-30T12:00:60+02:00'], // second 60
			['2026-04-30Tkaputt', '2026-04-30Tkaputt'], // unreadable rest: the date prefix is not taken
			['2026-04-30 kaputt', '2026-04-30 kaputt'],
			['2026-04-30T25:00', '2026-04-30T25:00'], // local time without zone, hour 25
			['2026-04-30X', '2026-04-30X'],
			['2026-04-300', '2026-04-300'],
			['2026-04-30T00:00:00+14:00', '2026-04-30'], // control: midnight with a real offset keeps the picked day
			['2026-04-30T00:00:00-12:00', '2026-04-30'],
			['2026-04-30T22:30:00Z', '2026-05-01'], // control: 00:30 in Berlin on 1 May
			['2026-04-30T23:59:59+0530', '2026-04-30'], // offset without colon
			['2026-04-30T10:15', '2026-04-30'], // control: local date-time keeps its date
			['2026-04-30 10:15:00.123', '2026-04-30'],
			['2026-04-30', '2026-04-30'],
		] as const) {
			expect(day(input), input).toBe(want);
		}
	});

	it('amounts are sent as text without float noise', () => {
		expect(amount(19.99)).toBe('19.99');
		expect(amount(0.1 + 0.2)).toBe('0.3');
		expect(amount(1e-7)).toBe('0.0000001');
		expect(amount('1234.50')).toBe('1234.50');
		expect(amount('')).toBeUndefined();
		expect(() => amount(Number.NaN)).toThrow();
	});

	it('review round 7, 4-F08: a retry across Berlin midnight sends the same body; a given date stays', () => {
		const fields = { number: 'RE-1', buyerName: 'K', lines: [{ name: 'A', quantity: 1, unit: 'C62', unitPrice: 1, vatRate: 19, description: '' }], additional: {} };
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date('2026-12-31T22:59:00Z'));
			const before = JSON.stringify(invoiceFromFields(fields as never));
			vi.setSystemTime(new Date('2026-12-31T23:01:00Z'));
			const after = JSON.stringify(invoiceFromFields(fields as never));
			expect(after).toBe(before);
			expect(JSON.parse(after).issueDate).toBeUndefined();
			expect(invoiceFromFields({ ...fields, issueDate: '2026-12-31' } as never).issueDate).toBe('2026-12-31');
		} finally {
			vi.useRealTimers();
		}
	});

	it('field mode builds the documented request body', () => {
		const body = invoiceFromFields({
			number: 'RE-2027-1',
			issueDate: '2027-01-15',
			buyerName: 'Kunde GmbH',
			buyerEmail: 'rechnung@kunde.example',
			buyerStreet: 'Weg 1',
			buyerPostcode: '10115',
			buyerCity: 'Berlin',
			buyerCountry: 'de',
			buyerReference: '04011000-12345-03',
			lines: [{ name: 'Beratung', quantity: 2.5, unit: 'HUR', unitPrice: 120, vatRate: 19, description: '' }],
			additional: { externalId: 'stripe:in_1', notes: 'Danke!\n\nZweite Zeile', skonto: '2 % 10 Tage', periodStart: '2027-01-01T00:00:00.000+01:00', template: 'klassisch' },
		});
		expect(body).toEqual({
			number: 'RE-2027-1',
			issueDate: '2027-01-15',
			buyerReference: '04011000-12345-03',
			externalId: 'stripe:in_1',
			skonto: '2 % 10 Tage',
			notes: ['Danke!', 'Zweite Zeile'],
			buyer: { name: 'Kunde GmbH', email: 'rechnung@kunde.example', address: { line1: 'Weg 1', postcode: '10115', city: 'Berlin', country: 'DE' } },
			lines: [{ name: 'Beratung', unit: 'HUR', quantity: '2.5', unitPrice: '120', vatRate: '19' }],
			period: { start: '2027-01-01' },
			design: { template: 'klassisch' },
		});
	});

	it('problem details become a readable list with fix links', () => {
		const d = describeProblem({
			code: 'VALIDATION_FAILED',
			detail: 'Die E-Rechnung ist nicht gültig.',
			issues: [
				{ code: 'FIELD_REQUIRED', path: 'buyer.address.city', message: 'Ort fehlt' },
				{ code: 'BR-DE-15', rule: 'BR-DE-15', message: 'Leitweg-ID fehlt', helpUrl: 'https://rechnungsrabe.de/tools/fehlercodes/br-de-15' },
			],
		});
		expect(d.message).toBe('Die E-Rechnung ist nicht gültig. (VALIDATION_FAILED)');
		expect(d.description).toBe('• buyer.address.city: Ort fehlt\n• Leitweg-ID fehlt [BR-DE-15] → https://rechnungsrabe.de/tools/fehlercodes/br-de-15');
	});

	it('signature check works like the server (webhooks.ts) and rejects old or forged events', () => {
		const secret = 'whsec_abc';
		const body = '{"id":"evt_1","type":"received.created"}';
		const t = 1_800_000_000;
		const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
		expect(verifySignature(secret, `t=${t},v1=${v1}`, body, t + 10)).toBe(true);
		expect(verifySignature(secret, `t=${t},v1=${v1}`, body, t + 301)).toBe(false);
		expect(verifySignature(secret, `t=${t},v1=${v1}`, body + ' ', t)).toBe(false);
		expect(verifySignature('whsec_other', `t=${t},v1=${v1}`, body, t)).toBe(false);
		expect(verifySignature(secret, undefined, body, t)).toBe(false);
	});
});

describe('Rechnungsrabe node', () => {
	const node = new Rechnungsrabe();

	it('create + send (auto) + PDF as binary', async () => {
		const ctx = context(
			{
				resource: 'invoice', operation: 'create', inputMode: 'json',
				invoiceJson: '{"number":"RE-1","buyer":{"name":"K"},"lines":[]}',
				idempotencyKey: 'order-1', sendAfterCreate: true, sendChannel: 'auto', sendTo: '', downloadFiles: 'main',
			},
			(c) => {
				if (c.method === 'POST' && c.url.endsWith('/invoices')) return invoice();
				if (c.method === 'POST' && c.url.endsWith('/invoices/inv_1/send')) return invoice({ status: 'sent', channel: 'email' });
				if (c.method === 'GET' && c.url.endsWith('/invoices/inv_1/pdf')) return { body: Buffer.from('%PDF-1.7'), headers: { 'content-disposition': 'attachment; filename="RE-1.pdf"' } };
				throw new Error(`unexpected ${c.method} ${c.url}`);
			},
		);
		const [items] = await node.execute.call(ctx as never);
		expect(ctx.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			'POST https://api.example.test/v1/invoices',
			'POST https://api.example.test/v1/invoices/inv_1/send',
			'GET https://api.example.test/v1/invoices/inv_1/pdf',
		]);
		expect(ctx.calls[0].headers?.['Idempotency-Key']).toBe('order-1');
		expect(ctx.calls[1].body).toEqual({ channel: 'auto' });
		expect(items[0].json.status).toBe('sent');
		expect(items[0].binary?.pdf).toMatchObject({ fileName: 'RE-1.pdf', mimeType: 'application/pdf' });
	});

	it('review round 4, 4-F08: a re-run after a lost answer returns the confirmed state, never ALREADY_SENT or a second send', async () => {
		const params = {
			resource: 'invoice', operation: 'create', inputMode: 'json', invoiceJson: '{"number":"RE-1","buyer":{"name":"K"},"lines":[]}',
			idempotencyKey: 'order-1', sendAfterCreate: true, sendChannel: 'auto', sendTo: '', downloadFiles: 'none',
		};
		const run = async (state: IDataObject | null, sendAnswer: unknown, replayed = true) => {
			const ctx = context(params, (c) => {
				if (c.method === 'POST' && c.url.endsWith('/invoices')) return { ...invoice(), ...(replayed ? { __headers: { 'Idempotent-Replayed': 'true' } } : {}) };
				if (c.method === 'GET' && c.url.endsWith('/invoices/inv_1') && state) return invoice(state);
				if (c.method === 'POST' && c.url.endsWith('/invoices/inv_1/send')) return sendAnswer;
				throw new Error(`unexpected ${c.method} ${c.url}`);
			});
			const out = await node.execute.call(ctx as never).catch((e) => e);
			return { out, calls: ctx.calls.map((c) => `${c.method} ${c.url.replace('https://api.example.test/v1', '')}`) };
		};
		// sent by the first run: read, not sent again
		let r = await run({ status: 'sent', channel: 'email' }, new Error('must not send'));
		expect(r.out[0][0].json.status).toBe('sent');
		expect(r.calls).toEqual(['POST /invoices', 'GET /invoices/inv_1']);
		// still sending: the open state
		r = await run({ status: 'sending' }, new Error('must not send'));
		expect(r.out[0][0].json.status).toBe('sending');
		// really not sent: sent now
		r = await run({ status: 'created' }, invoice({ status: 'sent' }));
		expect(r.out[0][0].json.status).toBe('sent');
		expect(r.calls).toEqual(['POST /invoices', 'GET /invoices/inv_1', 'POST /invoices/inv_1/send']);
		// sent in between (race): ALREADY_SENT → current state
		r = await run({ status: 'sent' }, httpError(409, { code: 'ALREADY_SENT', detail: 'Already sent.' }), false);
		expect(r.out[0][0].json.status).toBe('sent');
		expect(r.calls).toEqual(['POST /invoices', 'POST /invoices/inv_1/send', 'GET /invoices/inv_1']);
		// another send error stays an error
		r = await run(null, httpError(422, { code: 'RECIPIENT_INVALID', detail: 'Bad address.' }), false);
		expect(r.out).toBeInstanceOf(NodeApiError);
	});

	it('test key: files come inline, no extra download, base64 removed from JSON', async () => {
		const ctx = context(
			{ resource: 'invoice', operation: 'create', inputMode: 'json', invoiceJson: { number: 'X' }, downloadFiles: 'both' },
			() => ({ id: null, mode: 'test', status: 'created', number: 'TEST-X', format: 'zugferd', content: { pdf: { base64: 'JVBERg==' }, xml: { base64: 'PHg+' } } }),
		);
		const [items] = await node.execute.call(ctx as never);
		expect(ctx.calls).toHaveLength(1);
		expect(Object.keys(items[0].binary ?? {})).toEqual(['pdf', 'xml']);
		expect(items[0].json.content).toBeUndefined();
	});

	it('invalid invoice data: the error lists every issue with its path and help link', async () => {
		const ctx = context(
			{ resource: 'invoice', operation: 'check', inputMode: 'json', invoiceJson: '{}' },
			() => httpError(422, { code: 'INVOICE_INVALID', detail: 'Rechnung ungültig', issues: [{ code: 'FIELD_REQUIRED', path: 'number', message: 'Rechnungsnummer fehlt' }] }),
		);
		const err = await node.execute.call(ctx as never).catch((e) => e);
		expect(err).toBeInstanceOf(NodeApiError);
		expect(err.message).toBe('Rechnung ungültig (INVOICE_INVALID)');
		expect(err.description).toContain('number: Rechnungsnummer fehlt');
	});

	it('real n8n: the request helper already throws a NodeApiError – our readable text still wins', async () => {
		const problem = { code: 'INVOICE_INVALID', detail: 'Die Rechnungsdaten sind unvollständig oder fehlerhaft.', issues: [{ code: 'FIELD_REQUIRED', path: 'lines', message: 'Die Rechnung braucht mindestens eine Position („lines“).', rule: 'BG-25' }] };
		const n8nNode = { name: 'Rechnungsrabe', type: 'rechnungsrabe', typeVersion: 1, position: [0, 0] as [number, number], parameters: {} };
		const ctx = context(
			{ resource: 'invoice', operation: 'check', inputMode: 'json', invoiceJson: '{}' },
			() => new NodeApiError(n8nNode, httpError(422, problem) as never),
		);
		const err = await node.execute.call(ctx as never).catch((e) => e);
		expect(err).toBeInstanceOf(NodeApiError);
		expect(err.message).toBe('Die Rechnungsdaten sind unvollständig oder fehlerhaft. (INVOICE_INVALID)');
		expect(err.description).toContain('lines: Die Rechnung braucht mindestens eine Position');
		expect(err.description).toContain('[BG-25]');
	});

	it.each([true, false])('reads uploaded binary with validation enabled: %s', async (validate) => {
		const pdf = Buffer.from('%PDF-1.7 read');
		const parsed = { object: 'incoming', invoice: { number: 'RE-1' } };
		const ctx = context({ resource: 'file', operation: 'read', binaryPropertyName: 'source', validate }, () => parsed, { binary: { source: pdf } });

		const [items] = await node.execute.call(ctx as never);

		expect(ctx.calls).toEqual([expect.objectContaining({
			method: 'POST', url: 'https://api.example.test/v1/incoming', body: pdf,
			qs: validate ? { validate: 'true' } : undefined,
			headers: expect.objectContaining({ 'Content-Type': 'application/octet-stream' }),
		})]);
		expect(items.map((item) => item.json)).toEqual([parsed]);
	});

	it.each([
		{ to: 'xrechnung', bytes: '<invoice/>', extension: 'xml', mimeType: 'application/xml', name: 'RE-1.xml', validation: 'valid' },
		{ to: 'zugferd', bytes: '%PDF-1.7 converted', extension: 'pdf', mimeType: 'application/pdf', name: undefined, validation: undefined },
	])('converts an upload to $to and preserves the source item', async ({ to, bytes, extension, mimeType, name, validation }) => {
		const source = Buffer.from('source invoice');
		const headers: Record<string, string> = {};
		if (name) headers['content-disposition'] = `attachment; filename="${name}"`;
		if (validation) headers['x-rechnungsrabe-validation'] = validation;
		const ctx = context({
			resource: 'file', operation: 'convert', binaryPropertyName: 'source', binaryPropertyOut: 'converted', to,
		}, () => ({ body: Buffer.from(bytes), headers }), { binary: { source } });

		const [items] = await node.execute.call(ctx as never);

		expect(ctx.calls).toEqual([expect.objectContaining({
			method: 'POST', url: 'https://api.example.test/v1/convert', qs: { to }, body: source,
			headers: expect.objectContaining({ 'Content-Type': 'application/octet-stream' }),
		})]);
		expect(items[0].json).toEqual({ orderId: 'o-1', validation: validation ?? null });
		expect(items[0].binary).toEqual({
			...ctx.getInputData()[0].binary,
			converted: { data: Buffer.from(bytes).toString('base64'), fileName: name ?? `converted.${extension}`, mimeType },
		});
	});

	it('sends an existing invoice to the chosen email and returns the sent invoice', async () => {
		const sent = invoice({ status: 'sent', channel: 'email', sentTo: 'buyer@example.test' });
		const ctx = context({
			resource: 'invoice', operation: 'send', invoiceId: 'inv_1', channel: 'email', to: ' buyer@example.test ',
		}, () => sent);

		const [items] = await node.execute.call(ctx as never);

		expect(ctx.calls).toEqual([expect.objectContaining({
			method: 'POST', url: 'https://api.example.test/v1/invoices/inv_1/send', body: { channel: 'email', to: 'buyer@example.test' },
		})]);
		expect(items.map((item) => item.json)).toEqual([sent]);
	});

	it('downloads the validation report as JSON binary while retaining the input JSON', async () => {
		const report = Buffer.from('{"valid":true}');
		const ctx = context({
			resource: 'invoice', operation: 'download', invoiceId: 'inv_1', file: 'report', binaryPropertyOut: 'report',
		}, () => ({ body: report, headers: {} }));

		const [items] = await node.execute.call(ctx as never);

		expect(ctx.calls).toEqual([expect.objectContaining({
			method: 'GET', url: 'https://api.example.test/v1/invoices/inv_1/report',
		})]);
		expect(items[0].json).toEqual({ orderId: 'o-1' });
		expect(items[0].binary).toEqual({
			report: { data: report.toString('base64'), fileName: 'inv_1.json', mimeType: 'application/json' },
		});
	});

	it('validate a file: sends the raw bytes; "fail on invalid" stops with the findings', async () => {
		const pdf = Buffer.from('%PDF-1.7 test');
		const answer = () => ({
			object: 'validation', valid: false, headline: 'Die E-Rechnung ist ungültig.',
			findings: [{ level: 'error', code: 'BR-CO-10', title: 'Summe der Positionen stimmt nicht', helpUrl: 'https://rechnungsrabe.de/tools/fehlercodes/br-co-10' }],
		});
		const ok = context({ resource: 'file', operation: 'validate', binaryPropertyName: 'data', failOnInvalid: false }, answer, { binary: { data: pdf } });
		const [items] = await node.execute.call(ok as never);
		expect(ok.calls[0]).toMatchObject({ method: 'POST', url: 'https://api.example.test/v1/validate', body: pdf });
		expect(ok.calls[0].headers?.['Content-Type']).toBe('application/octet-stream');
		expect(items[0].json.valid).toBe(false);

		const strict = context({ resource: 'file', operation: 'validate', binaryPropertyName: 'data', failOnInvalid: true }, answer, { binary: { data: pdf } });
		const err = await node.execute.call(strict as never).catch((e) => e);
		expect(err.message).toBe('Die E-Rechnung ist ungültig.');
		expect(err.description).toContain('[BR-CO-10] Summe der Positionen stimmt nicht → https://rechnungsrabe.de/tools/fehlercodes/br-co-10');
	});

	it('get many pages through the list with "before"', async () => {
		const page = (n: number, from: number) => Array.from({ length: n }, (_, k) => ({ id: `r${from + k}`, receivedAt: `2027-01-${String(30 - from - k).padStart(2, '0')}T00:00:00Z` }));
		const ctx = context({ resource: 'received', operation: 'getAll', returnAll: true, since: '' }, (c) =>
			c.qs?.before ? { data: page(2, 100), hasMore: false } : { data: page(100, 0), hasMore: true },
		);
		const [items] = await node.execute.call(ctx as never);
		expect(items).toHaveLength(102);
		expect(ctx.calls[1].qs?.before).toBe(page(100, 0)[99].receivedAt);
		expect(ctx.calls[1].qs?.beforeId).toBe('r99');
		expect(ctx.calls[0].qs?.beforeId).toBeUndefined();
	});

	it('review round 2, 4-F18: a missing or broken list is an error, never a short result; a regular empty list is fine', async () => {
		const page1 = { data: [{ id: 'cus_1', createdAt: '2027-01-02T00:00:00Z' }], hasMore: true };
		const broken: unknown[] = [{ hasMore: true }, { data: null, hasMore: false }, { data: 'x', hasMore: false }, { data: [1], hasMore: false }, { data: [], hasMore: true }, { data: [{ id: 'c' }], hasMore: 'yes' }, undefined];
		for (const second of broken) {
			const ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.before ? second : page1));
			const err = await node.execute.call(ctx as never).catch((e) => e);
			expect(err, JSON.stringify(second)).toBeInstanceOf(NodeApiError);
			expect(err.message).toContain('incomplete list');
		}
		// first page broken as well
		const first = context({ resource: 'product', operation: 'getAll', returnAll: true, filters: {} }, () => ({ hasMore: false }));
		expect(await node.execute.call(first as never).catch((e) => e)).toBeInstanceOf(NodeApiError);
		// a real empty list and a regular last page
		let ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, () => ({ data: [], hasMore: false }));
		expect((await node.execute.call(ctx as never))[0]).toHaveLength(0);
		ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.before ? { data: [{ id: 'cus_2', createdAt: '2027-01-01T00:00:00Z' }], hasMore: false } : page1));
		expect((await node.execute.call(ctx as never))[0].map((i) => i.json.id)).toEqual(['cus_1', 'cus_2']);
	});

	it('review round 4, 4-F07: a page without "hasMore" (or with a non-boolean) is an error, never the last page', async () => {
		const page1 = { data: [{ id: 'a', createdAt: '2027-01-03T00:00:00Z' }], hasMore: true };
		const third = { data: [{ id: 'c', createdAt: '2027-01-01T00:00:00Z' }], hasMore: false };
		for (const second of [
			{ data: [{ id: 'b', createdAt: '2027-01-02T00:00:00Z' }] },
			{ data: [{ id: 'b', createdAt: '2027-01-02T00:00:00Z' }], hasMore: null },
			{ data: [{ id: 'b', createdAt: '2027-01-02T00:00:00Z' }], hasMore: 0 },
			{ data: [{ id: 'b', createdAt: '2027-01-02T00:00:00Z' }], hasMore: 'false' },
		]) {
			const ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.beforeId === 'b' ? third : c.qs?.before ? second : page1));
			const err = await node.execute.call(ctx as never).catch((e) => e);
			expect(err, JSON.stringify(second)).toBeInstanceOf(NodeApiError);
			expect(err.message).toContain('incomplete list');
		}
		// first page without "hasMore", and the webhook list of the trigger: also broken
		const first = context({ resource: 'invoice', operation: 'getAll', returnAll: true, filters: {} }, () => ({ data: [] }));
		expect(await node.execute.call(first as never).catch((e) => e)).toBeInstanceOf(NodeApiError);
		// controls: correctly set "hasMore" walks all pages; a regular empty last page ends the list
		let ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.beforeId === 'b' ? third : c.qs?.before ? { data: [{ id: 'b', createdAt: '2027-01-02T00:00:00Z' }], hasMore: true } : page1));
		expect((await node.execute.call(ctx as never))[0].map((i) => i.json.id)).toEqual(['a', 'b', 'c']);
		ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.before ? { data: [], hasMore: false } : page1));
		expect((await node.execute.call(ctx as never))[0].map((i) => i.json.id)).toEqual(['a']);
	});

	it('review round 2, finding 43: "hasMore" without a complete, moving cursor is an error, never a partial list', async () => {
		// last item of a page with more to come: no timestamp, wrong types, no id
		const lastItems: unknown[] = [{ id: 'A' }, { id: 'A', createdAt: '' }, { id: 'A', createdAt: 5 }, { id: 'A', createdAt: null }, { createdAt: '2027-01-02T00:00:00Z' }, { id: 7, createdAt: '2027-01-02T00:00:00Z' }];
		for (const last of lastItems) {
			for (const [resource, filters] of [['customer', { filters: {} }], ['received', { since: '' }]] as const) {
				const ctx = context({ resource, operation: 'getAll', returnAll: true, ...filters }, (c) => (c.qs?.before ? { data: [], hasMore: false } : { data: [last], hasMore: true }));
				const err = await node.execute.call(ctx as never).catch((e) => e);
				expect(err, `${resource} ${JSON.stringify(last)}`).toBeInstanceOf(NodeApiError);
				expect(err.message).toContain('incomplete list');
			}
		}
		// the same cursor again (server ignores "before"): stops instead of looping or repeating items
		const same = { data: [{ id: 'A', createdAt: '2027-01-02T00:00:00Z' }], hasMore: true };
		const loop = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, () => same);
		const err = await node.execute.call(loop as never).catch((e) => e);
		expect(err).toBeInstanceOf(NodeApiError);
		expect(loop.calls.length).toBe(2);
		// a regular cursor still pages, also with equal timestamps (the id moves on)
		const ok = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) =>
			c.qs?.beforeId === 'A' ? { data: [{ id: 'B', createdAt: '2027-01-02T00:00:00Z' }], hasMore: false } : same,
		);
		expect((await node.execute.call(ok as never))[0].map((i) => i.json.id)).toEqual(['A', 'B']);
	});

	it('lookups call the matching endpoint', async () => {
		const ctx = context({ resource: 'lookup', operation: 'peppol', peppolBy: 'leitwegId', peppolValue: '991-12345-73' }, () => ({ reachable: true }));
		await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({ method: 'POST', url: 'https://api.example.test/v1/peppol/lookup', body: { leitwegId: '991-12345-73' } });
	});
	it('saved customer, payment with idempotency, cancel and reminder', async () => {
		let ctx = context({ resource: 'customer', operation: 'create', name: 'K AG', additionalFields: { number: 'K-1', city: 'Berlin' } }, () => ({ id: 'cus_1' }));
		await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({ method: 'POST', url: 'https://api.example.test/v1/customers', body: { name: 'K AG', number: 'K-1', address: { city: 'Berlin', country: 'DE' } } });
		ctx = context({ resource: 'invoice', operation: 'recordPayment', invoiceId: 'inv_1', paymentAmount: '1785.00', paymentReference: 'pi_1' }, () => ({ id: 'pay_1' }));
		await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({ method: 'POST', url: 'https://api.example.test/v1/invoices/inv_1/payments', body: { amount: '1785.00', reference: 'pi_1' }, headers: { 'Idempotency-Key': 'pi_1' } });
		ctx = context({ resource: 'invoice', operation: 'cancel', invoiceId: 'inv_1', cancelReason: 'storniert' }, () => ({ id: 'inv_2' }));
		await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({ url: 'https://api.example.test/v1/invoices/inv_1/credit-notes', body: { reason: 'storniert' } });
		ctx = context({ resource: 'invoice', operation: 'sendReminder', invoiceId: 'inv_1', reminderStage: 2 }, () => ({ stage: 2 }));
		await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({ url: 'https://api.example.test/v1/invoices/inv_1/reminders', body: { stage: 2 } });
	});
	it('preview: JSON request, PDF comes back as binary', async () => {
		const ctx = context(
			{ resource: 'invoice', operation: 'preview', inputMode: 'json', invoiceJson: '{"buyer":{"name":"K"},"lines":[]}', binaryPropertyOut: 'data' },
			() => ({ body: Buffer.from('%PDF-1.7'), headers: { 'content-disposition': 'inline; filename="VORSCHAU-1.pdf"' } }),
		);
		const [items] = await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({ method: 'POST', url: 'https://api.example.test/v1/invoices/preview', headers: { 'Content-Type': 'application/json' } });
		expect(JSON.parse(ctx.calls[0].body as string)).toEqual({ buyer: { name: 'K' }, lines: [] });
		expect(items[0].binary?.data).toMatchObject({ fileName: 'VORSCHAU-1.pdf', mimeType: 'application/pdf' });
	});
	it('recurring: create with schedule + template, pause, resume, end, run now', async () => {
		let ctx = context(
			{
				resource: 'recurring', operation: 'create', interval: 'quarter', intervalCount: 1, startDate: '2027-01-01T00:00:00',
				period: 'previous', send: true, templateJson: '{"customer":"cus_1","lines":[{"product":"prod_1","quantity":"3"}]}',
				recurringOptions: { daysUntilDue: 30, externalId: 'V-7', idempotencyKey: 'v-7' },
			},
			() => ({ id: 'rec_1', status: 'active' }),
		);
		await node.execute.call(ctx as never);
		expect(ctx.calls[0]).toMatchObject({
			method: 'POST', url: 'https://api.example.test/v1/recurring-invoices', headers: { 'Idempotency-Key': 'v-7' },
			body: { interval: 'quarter', intervalCount: 1, startDate: '2027-01-01', period: 'previous', send: true, daysUntilDue: 30, externalId: 'V-7', invoice: { customer: 'cus_1', lines: [{ product: 'prod_1', quantity: '3' }] } },
		});
		const steps: Array<[string, string, string, unknown]> = [
			['pause', 'POST', '/recurring-invoices/rec_1', { status: 'paused' }],
			['resume', 'POST', '/recurring-invoices/rec_1', { status: 'active' }],
			['end', 'DELETE', '/recurring-invoices/rec_1', undefined],
			['run', 'POST', '/recurring-invoices/rec_1/run', undefined],
		];
		for (const [operation, method, path, body] of steps) {
			ctx = context({ resource: 'recurring', operation, recurringId: 'rec_1' }, () => ({ id: 'rec_1' }));
			await node.execute.call(ctx as never);
			expect(ctx.calls[0]).toMatchObject({ method, url: `https://api.example.test/v1${path}` });
			expect(ctx.calls[0].body).toEqual(body);
		}
	});
});

describe('Rechnungsrabe Trigger', () => {
	const trigger = new RechnungsrabeTrigger();
	const hooks = trigger.webhookMethods.default;

	it('4-F11: keeps the live hook for a canonical URL match and replaces changed registrations', async () => {
		const url = 'https://n8n.example.org/receive?source=workflow';
		const events = ['invoice.sent', 'received.created'];
		for (const [stored, selected, matches] of [
			[url, [...events].reverse(), true],
			[url.replace('/receive', '/Receive'), events, false],
			[url.replace('workflow', 'other'), events, false],
			[url, ['received.created'], false],
		] as const) {
			const ctx = {
				...context({ events: [...selected] }, (c) => c.method === 'GET'
					? { data: [{ id: 'wh_1', url: stored, events }], hasMore: false }
					: { deleted: true }, { staticData: { webhookId: 'wh_1', webhookSecret: 'whsec_1' } }),
				getNodeWebhookUrl: () => 'https://N8N.Example.org:443/receive?source=workflow',
			};
			expect(await hooks.checkExists.call(ctx as never)).toBe(matches);
			expect(ctx.calls.map((c) => c.method)).toEqual(matches ? ['GET'] : ['GET', 'DELETE']);
			expect(ctx.staticData).toEqual(matches ? { webhookId: 'wh_1', webhookSecret: 'whsec_1' } : {});
		}
	});

	it('R9 keeps the registration when its replacement URL is missing or invalid', async () => {
		for (const url of [undefined, null, '', 'not a URL', 'https://', 'http://n8n.example.org/receive',
			'https://user@n8n.example.org/receive', 'https://n8n.example.org/receive#fragment',
			'https://n8n.example.org/receive\uFFFF', 'https://n8n.example.org/receive\uD800']) {
			const stored = { webhookId: 'wh_1', webhookSecret: 'whsec_1' };
			const ctx = {
				...context({ events: ['invoice.sent'] }, (c) => c.method === 'GET'
					? { data: [{ id: 'wh_1', url: 'https://n8n.example.org/receive', events: ['invoice.sent'] }], hasMore: false }
					: { deleted: true }, { staticData: { ...stored } }),
				getNodeWebhookUrl: () => url,
			};
			await expect(hooks.checkExists.call(ctx as never)).rejects.toThrow();
			await expect(hooks.create.call(ctx as never)).rejects.toThrow();
			expect(ctx.calls).toEqual([]);
			expect(ctx.staticData).toEqual(stored);
		}
	});

	it('registers a webhook for the chosen events and keeps id + secret; removes it again', async () => {
		const ctx = context({ events: ['received.created', 'invoice.sent'] }, (c) => {
			if (c.method === 'POST') return { id: 'wh_1', url: 'https://n8n.example.org/webhook/abc/webhook', events: ['received.created', 'invoice.sent'], secret: 'whsec_1' };
			if (c.method === 'GET') return { data: [{ id: 'wh_1', url: 'https://n8n.example.org/webhook/abc/webhook', events: ['invoice.sent', 'received.created'] }], hasMore: false };
			if (c.method === 'DELETE') return { deleted: true };
			return undefined;
		});
		expect(await hooks.checkExists.call(ctx as never)).toBe(false);
		expect(await hooks.create.call(ctx as never)).toBe(true);
		expect(ctx.calls[0].body).toEqual({ url: 'https://n8n.example.org/webhook/abc/webhook', events: ['received.created', 'invoice.sent'], description: `n8n: Stripe → E-Rechnung ${hookMarker('https://n8n.example.org/webhook/abc/webhook')}` });
		expect(ctx.staticData).toEqual({ webhookId: 'wh_1', webhookSecret: 'whsec_1' });
		expect(await hooks.checkExists.call(ctx as never)).toBe(true);
		expect(await hooks.delete.call(ctx as never)).toBe(true);
		expect(ctx.calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://api.example.test/v1/webhooks/wh_1' });
		expect(ctx.staticData).toEqual({});
	});

	it('review round 2, 4-F18: a broken webhook list stops the check instead of creating a second webhook', async () => {
		for (const list of [{}, { data: null }, { data: 'x' }]) {
			const ctx = context({ events: ['invoice.sent'] }, () => list, { staticData: { webhookId: 'wh_1', webhookSecret: 's' } });
			await expect(hooks.checkExists.call(ctx as never)).rejects.toThrow(/incomplete list/);
			expect(ctx.staticData).toEqual({ webhookId: 'wh_1', webhookSecret: 's' });
		}
	});

	it('removing a webhook ignores only 404; other errors are thrown, never swallowed', async () => {
		const hook = { id: 'wh_1', url: 'https://n8n.example.org/webhook/abc/webhook', events: ['invoice.sent'] };
		// delete(): already gone (404) is fine
		let ctx = context({ events: ['invoice.sent'] }, () => httpError(404, { error: { code: 'NOT_FOUND', message: 'not found' } }), { staticData: { webhookId: 'wh_1', webhookSecret: 's' } });
		expect(await hooks.delete.call(ctx as never)).toBe(true);
		expect(ctx.staticData).toEqual({});
		// delete(): 500 / 401 / network error is thrown and the stored id stays
		for (const err of [httpError(500, { error: { code: 'INTERNAL', message: 'boom' } }), httpError(401, { error: { code: 'UNAUTHORIZED', message: 'bad key' } }), new Error('socket hang up')]) {
			ctx = context({ events: ['invoice.sent'] }, () => err, { staticData: { webhookId: 'wh_1', webhookSecret: 's' } });
			await expect(hooks.delete.call(ctx as never)).rejects.toThrow();
			expect(ctx.staticData).toEqual({ webhookId: 'wh_1', webhookSecret: 's' });
		}
		// checkExists(): changed events → old webhook is removed; a failed removal is thrown, no second webhook
		ctx = context({ events: ['received.created'] }, (c) => (c.method === 'GET' ? { data: [hook], hasMore: false } : httpError(503, { error: { code: 'UNAVAILABLE', message: 'later' } })), { staticData: { webhookId: 'wh_1', webhookSecret: 's' } });
		await expect(hooks.checkExists.call(ctx as never)).rejects.toThrow();
		expect(ctx.staticData).toEqual({ webhookId: 'wh_1', webhookSecret: 's' });
		expect(ctx.calls.some((c) => c.method === 'POST')).toBe(false);
		// checkExists(): 404 on removal → treated as gone, a new one may be created
		ctx = context({ events: ['received.created'] }, (c) => (c.method === 'GET' ? { data: [hook], hasMore: false } : httpError(404, { error: { code: 'NOT_FOUND', message: 'not found' } })), { staticData: { webhookId: 'wh_1', webhookSecret: 's' } });
		expect(await hooks.checkExists.call(ctx as never)).toBe(false);
		expect(ctx.staticData).toEqual({});
	});

	it('4-F09: incomplete webhook credentials leave activation open for retry', async () => {
		const invalid = [undefined, null, '', '  ', 42].flatMap((value) => [
			{ id: value, secret: 'whsec_1' }, { id: 'wh_1', secret: value },
		]);
		for (const partial of [null, {}, ...invalid]) {
			const ctx = context({ events: ['invoice.sent'] }, () => partial);
			await expect(hooks.create.call(ctx as never)).rejects.toThrow('Rechnungsrabe returned incomplete registration data (webhook ID or secret missing). Please try activating again.');
			expect(ctx.staticData).toEqual({});
		}
	});

	it('review round 7, 4-F09: a lost 201 of the webhook creation is completed by replacing the own orphan, never another workflow\'s hook', async () => {
		const own = 'https://n8n.example.org/webhook/abc/webhook';
		const other = { id: 'wh_other', url: 'https://n8n.example.org/webhook/zzz/webhook', events: ['invoice.sent'] };
		const duplicate = () => httpError(409, { type: 'about:blank', code: 'WEBHOOK_DUPLICATE', detail: 'There is already a webhook for this URL.' });
		// the first POST created wh_1, its answer was lost: n8n has no id; the retry gets WEBHOOK_DUPLICATE
		let posts = 0;
		const ctx = context({ events: ['invoice.sent'] }, (c) => {
			if (c.method === 'POST') return ++posts === 1 ? duplicate() : { id: 'wh_2', url: own, events: ['invoice.sent'], secret: 'whsec_2' };
			if (c.method === 'GET') return { data: [other, { id: 'wh_1', url: own, events: ['invoice.sent'], description: `n8n: x ${hookMarker(own)}` }], hasMore: false };
			if (c.method === 'DELETE') return { deleted: true };
			return undefined;
		});
		expect(await hooks.checkExists.call(ctx as never)).toBe(false);
		expect(await hooks.create.call(ctx as never)).toBe(true);
		expect(ctx.staticData).toEqual({ webhookId: 'wh_2', webhookSecret: 'whsec_2' });
		const deletes = ctx.calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
		expect(deletes).toEqual(['https://api.example.test/v1/webhooks/wh_1']);
		// the duplicate is not in the list (e.g. removed in between, or another spelling): error, nothing deleted
		const gone = context({ events: ['invoice.sent'] }, (c) => (c.method === 'POST' ? duplicate() : c.method === 'GET' ? { data: [other], hasMore: false } : { deleted: true }));
		await expect(hooks.create.call(gone as never)).rejects.toThrow(/not in the webhook list/);
		expect(gone.calls.some((c) => c.method === 'DELETE')).toBe(false);
		expect(gone.staticData).toEqual({});
		// a failed removal of the orphan is thrown, no second creation
		const stuck = context({ events: ['invoice.sent'] }, (c) => (c.method === 'POST' ? duplicate() : c.method === 'GET' ? { data: [{ id: 'wh_1', url: own, events: [], description: hookMarker(own) }], hasMore: false } : httpError(503, { code: 'UNAVAILABLE', detail: 'later' })));
		await expect(hooks.create.call(stuck as never)).rejects.toThrow();
		expect(stuck.calls.filter((c) => c.method === 'POST').length).toBe(1);
		// other errors of the creation stay errors (no list, no removal)
		const limit = context({ events: ['invoice.sent'] }, (c) => (c.method === 'POST' ? httpError(409, { code: 'WEBHOOK_LIMIT', detail: 'At most 25.' }) : { data: [], hasMore: false }));
		await expect(hooks.create.call(limit as never)).rejects.toThrow();
		expect(limit.calls.map((c) => c.method)).toEqual(['POST']);
	});

	it('review round 7, finding G12: a webhook set up by hand on the same address is never removed or replaced', async () => {
		const own = 'https://n8n.example.org/webhook/abc/webhook';
		const duplicate = () => httpError(409, { type: 'about:blank', code: 'WEBHOOK_DUPLICATE', detail: 'There is already a webhook for this URL.' });
		const foreign = [
			{ id: 'wh_manual', url: own, events: ['payment.received'] },
			{ id: 'wh_manual', url: own, events: ['payment.received'], description: null },
			{ id: 'wh_manual', url: own, events: ['payment.received'], description: 'Buchhaltung' },
			{ id: 'wh_manual', url: own, events: ['payment.received'], description: 'n8n: Stripe → E-Rechnung' },
			// marker of another node's address
			{ id: 'wh_manual', url: own, events: ['payment.received'], description: `n8n: x ${hookMarker('https://n8n.example.org/webhook/zzz/webhook')}` },
		];
		for (const hook of foreign) {
			const ctx = context({ events: ['invoice.sent'] }, (c) => (c.method === 'POST' ? duplicate() : c.method === 'GET' ? { data: [hook], hasMore: false } : { deleted: true }));
			await expect(hooks.create.call(ctx as never), JSON.stringify(hook)).rejects.toThrow(/not created by this node/);
			expect(ctx.calls.map((c) => c.method)).toEqual(['POST', 'GET']);
			expect(ctx.staticData).toEqual({});
		}
		// the marker survives a long workflow name and stays within 200 characters
		const long = context({ events: ['invoice.sent'] }, () => ({ id: 'wh_9', secret: 's' }));
		long.getWorkflow = () => ({ id: 'w1', name: 'W'.repeat(400) });
		await hooks.create.call(long as never);
		const description = (long.calls[0].body as IDataObject).description as string;
		expect(description.length).toBeLessThanOrEqual(200);
		expect(description.endsWith(hookMarker(own))).toBe(true);
		// different node addresses get different markers
		expect(hookMarker(own)).not.toBe(hookMarker('https://n8n.example.org/webhook/abd/webhook'));
	});

	it('only signed events start the workflow', async () => {
		const secret = 'whsec_1';
		const event = { id: 'evt_1', object: 'event', type: 'received.created', createdAt: '2027-01-15T10:00:00Z', data: { id: 'r1', number: 'ER-7' } };
		const raw = JSON.stringify(event);
		const now = Math.floor(Date.now() / 1000);
		const sig = `t=${now},v1=${createHmac('sha256', secret).update(`${now}.${raw}`).digest('hex')}`;
		const run = async (signature: string) => {
			let status = 200;
			const ctx = {
				...context({ output: 'data' }, () => undefined, { staticData: { webhookId: 'wh_1', webhookSecret: secret } }),
				getRequestObject: () => ({ rawBody: Buffer.from(raw), body: event }),
				getHeaderData: () => ({ 'rechnungsrabe-signature': signature }),
				getResponseObject: () => ({ status: (s: number) => ({ send: () => (status = s) }) }),
			};
			const res = await trigger.webhook.call(ctx as never);
			return { res, status };
		};
		const good = await run(sig);
		expect(good.res.workflowData?.[0][0].json).toEqual({ id: 'r1', number: 'ER-7', event: 'received.created', eventId: 'evt_1', eventCreatedAt: '2027-01-15T10:00:00Z' });
		const bad = await run(sig.replace(/v1=(.)/, (_m, c: string) => `v1=${c === '0' ? '1' : '0'}`));
		expect(bad.res).toEqual({ noWebhookResponse: true });
		expect(bad.status).toBe(401);
	});

	it('refuses an http webhook address before calling the API', async () => {
		const ctx = { ...context({ events: ['invoice.sent'] }, () => undefined), getNodeWebhookUrl: () => 'http://localhost:5678/webhook/x' };
		await expect(hooks.create.call(ctx as never)).rejects.toThrow('Please set WEBHOOK_URL to a valid public HTTPS address for n8n on the default port 443');
		expect(ctx.calls).toHaveLength(0);
	});

	it('names the port rule when WEBHOOK_URL has another port (the API only calls port 443)', async () => {
		const ctx = { ...context({ events: ['invoice.sent'] }, () => undefined), getNodeWebhookUrl: () => 'https://n8n.example.org:8443/webhook/x' };
		await expect(hooks.create.call(ctx as never)).rejects.toThrow(/default port 443 \(no other port/);
		expect(ctx.calls).toHaveLength(0);
	});
});

describe('workflow templates', () => {
	// Vite's import.meta.glob keeps the test free of fs/path (n8n's cloud lint forbids them in the package).
	const templates = (import.meta as unknown as { glob: (p: string, o: object) => Record<string, string> }).glob('../templates/*.json', { eager: true, query: '?raw', import: 'default' });
	const known: Record<string, Set<string>> = {
		'n8n-nodes-rechnungsrabe.rechnungsrabe': new Set(new Rechnungsrabe().description.properties.map((p) => p.name)),
		'n8n-nodes-rechnungsrabe.rechnungsrabeTrigger': new Set(new RechnungsrabeTrigger().description.properties.map((p) => p.name)),
	};
	expect(Object.keys(templates).length).toBeGreaterThanOrEqual(3);
	for (const [file, raw] of Object.entries(templates)) {
		it(`${file}: our nodes only use existing parameters, connections point to existing nodes`, () => {
			const wf = JSON.parse(raw) as { nodes: Array<{ name: string; type: string; parameters: IDataObject }>; connections: Record<string, { main: Array<Array<{ node: string }>> }> };
			const names = new Set(wf.nodes.map((n) => n.name));
			for (const n of wf.nodes) {
				if (!known[n.type]) continue;
				for (const p of Object.keys(n.parameters)) expect(known[n.type].has(p), `${n.name}.${p}`).toBe(true);
			}
			for (const [from, c] of Object.entries(wf.connections)) {
				expect(names.has(from)).toBe(true);
				for (const out of c.main) for (const t of out) expect(names.has(t.node), t.node).toBe(true);
			}
		});
	}
});

describe('Base URL', () => {
	it('only https; default when empty', () => {
		expect(checkedBaseUrl(undefined)).toBe('https://api.rechnungsrabe.de/v1');
		expect(checkedBaseUrl('https://example.supabase.co/functions/v1/api/v1/')).toBe('https://example.supabase.co/functions/v1/api/v1');
		expect(() => checkedBaseUrl('http://api.rechnungsrabe.de/v1')).toThrow(/https/);
		expect(() => checkedBaseUrl('ftp://x')).toThrow(/https/);
	});
});

describe('Review test 11', () => {
	const node = new Rechnungsrabe();
	it('F03: a reference with spaces becomes a stable header-safe Idempotency-Key', async () => {
		const keys: string[] = [];
		for (const ref of ['Teilzahlung 1', 'Teilzahlung 1', 'Teilzahlung 2']) {
			const ctx = context({ resource: 'invoice', operation: 'recordPayment', invoiceId: 'inv_1', paymentAmount: '10.00', paymentReference: ref }, () => ({ id: 'pay_1' }));
			await node.execute.call(ctx as never);
			expect((ctx.calls[0].body as IDataObject).reference).toBe(ref);
			keys.push(String(ctx.calls[0].headers?.['Idempotency-Key']));
		}
		expect(keys[0]).toMatch(/^[\x21-\x7e]{1,200}$/);
		expect(keys[1]).toBe(keys[0]);
		expect(keys[2]).not.toBe(keys[0]);
	});
	it('F04: create product sends the VAT category and exemption reason', async () => {
		const ctx = context(
			{ resource: 'product', operation: 'create', name: 'Kurs', additionalFields: { vatRate: '0', vatCategory: 'E', vatExemptionReason: 'Steuerfrei nach § 4 Nr. 21 UStG' } },
			() => ({ id: 'prod_1' }),
		);
		await node.execute.call(ctx as never);
		expect(ctx.calls[0].body).toMatchObject({ name: 'Kurs', vatRate: '0', vatCategory: 'E', vatExemptionReason: 'Steuerfrei nach § 4 Nr. 21 UStG' });
	});
});

describe('review round 6, 4-F07', () => {
	it('an entry without id ({} or empty id) next to valid items is an error on the first, a follow-up and the last page', async () => {
		const node = new Rechnungsrabe();
		const item = (id: string, createdAt: string) => ({ id, createdAt });
		for (const bad of [{}, { createdAt: '2027-01-02T00:00:00Z' }, { id: '', createdAt: '2027-01-02T00:00:00Z' }, { id: '  ', createdAt: '2027-01-02T00:00:00Z' }, { id: 7, createdAt: '2027-01-02T00:00:00Z' }]) {
			for (const pos of [0, 1]) {
				for (const page of ['first', 'follow-up', 'last'] as const) {
					const rows: unknown[] = [item('x1', '2027-01-02T00:00:00Z'), item('x2', '2027-01-02T00:00:00Z'), item('x3', '2027-01-02T00:00:00Z')];
					rows[pos] = bad;
					const first = { data: page === 'first' ? rows : [item('a', '2027-01-03T00:00:00Z')], hasMore: true };
					const second = { data: page === 'follow-up' ? rows : [item('b', '2027-01-02T12:00:00Z')], hasMore: page !== 'follow-up' ? true : true };
					const last = { data: page === 'last' ? rows : [item('c', '2027-01-01T00:00:00Z')], hasMore: false };
					for (const resource of ['customer', 'product'] as const) {
						const ctx = context({ resource, operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.beforeId === 'b' || c.qs?.beforeId === 'x3' ? last : c.qs?.before ? second : first));
						const err = await node.execute.call(ctx as never).catch((e) => e);
						expect(err, `${resource} ${page} ${pos} ${JSON.stringify(bad)}`).toBeInstanceOf(NodeApiError);
						expect(err.message).toContain('incomplete list');
					}
				}
			}
		}
		// control: complete pages pass
		const ctx = context({ resource: 'customer', operation: 'getAll', returnAll: true, filters: {} }, (c) => (c.qs?.before ? { data: [item('b', '2027-01-02T00:00:00Z')], hasMore: false } : { data: [item('a', '2027-01-03T00:00:00Z')], hasMore: true }));
		expect((await node.execute.call(ctx as never))[0].map((i) => i.json.id)).toEqual(['a', 'b']);
	});
});
