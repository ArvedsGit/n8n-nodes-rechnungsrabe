import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	customerFields,
	customerOperations,
	fileFields,
	fileOperations,
	invoiceFields,
	invoiceOperations,
	lookupFields,
	lookupOperations,
	productFields,
	productOperations,
	receivedFields,
	receivedOperations,
	recurringFields,
	recurringOperations,
	resourceProperty,
} from './descriptions';
import type { FileResponse } from './GenericFunctions';
import { amount, apiRequest, apiRequestAll, customerBody, day, invoiceFromFields, paymentKey, productBody } from './GenericFunctions';

const MIME: Record<string, string> = { pdf: 'application/pdf', xml: 'application/xml', json: 'application/json' };

/** File name from Content-Disposition, else a fallback. */
function fileNameOf(headers: Record<string, string>, fallback: string): string {
	const cd = headers['content-disposition'] ?? headers['Content-Disposition'];
	const m = cd ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd) : null;
	return m ? decodeURIComponent(m[1]) : fallback;
}

export class Rechnungsrabe implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Rechnungsrabe',
		name: 'rechnungsrabe',
		icon: { light: 'file:rechnungsrabe.svg', dark: 'file:rechnungsrabe.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Create, validate, send and receive German e-invoices (ZUGFeRD, XRechnung, Peppol)',
		defaults: { name: 'Rechnungsrabe' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'rechnungsrabeApi', required: true }],
		properties: [
			resourceProperty,
			invoiceOperations,
			fileOperations,
			receivedOperations,
			lookupOperations,
			customerOperations,
			productOperations,
			recurringOperations,
			...invoiceFields,
			...fileFields,
			...receivedFields,
			...lookupFields,
			...customerFields,
			...productFields,
			...recurringFields,
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const out: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const results = await run.call(this, resource, operation, i, items[i]);
				for (const r of results) out.push({ ...r, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					out.push({
						json: { error: (error as Error).message, description: (error as { description?: string }).description },
						pairedItem: { item: i },
					});
					continue;
				}
				if (error instanceof NodeApiError) throw new NodeApiError(this.getNode(), error as unknown as JsonObject); // returns it unchanged
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}
		return [out];
	}
}

async function run(
	this: IExecuteFunctions,
	resource: string,
	operation: string,
	i: number,
	item: INodeExecutionData,
): Promise<INodeExecutionData[]> {
	const one = (json: IDataObject): INodeExecutionData[] => [{ json }];

	if (resource === 'invoice') {
		if (operation === 'create' || operation === 'check' || operation === 'preview') {
			const body = invoiceBody.call(this, i);
			if (operation === 'check') {
				return one(await apiRequest.call(this, 'POST', '/invoices/check', { body, itemIndex: i }));
			}
			if (operation === 'preview') {
				const res = (await apiRequest.call(this, 'POST', '/invoices/preview', { body, file: true, itemIndex: i })) as FileResponse;
				const name = fileNameOf(res.headers, 'preview.pdf');
				const prop = this.getNodeParameter('binaryPropertyOut', i) as string;
				return [{
					json: { preview: true, fileName: name },
					binary: { [prop]: await this.helpers.prepareBinaryData(res.body, name, MIME.pdf) },
				}];
			}
			const key = (this.getNodeParameter('idempotencyKey', i, '') as string).trim();
			const created = (await apiRequest.call(this, 'POST', '/invoices', {
				body,
				headers: key ? { 'Idempotency-Key': key } : undefined,
				withHeaders: true,
				itemIndex: i,
			})) as { body: IDataObject; headers: Record<string, string> };
			let invoice = created.body;
			if (this.getNodeParameter('sendAfterCreate', i, false) && invoice.id) {
				// A re-run with the same Idempotency-Key gets the stored "created" answer of the first run, which may have
				// sent the invoice already (answer lost): read the current state first, send only a "created" one, and take
				// ALREADY_SENT as "sent" instead of a failed step (review round 4, 4-F08)
				const id = encodeURIComponent(invoice.id as string);
				const current = async () => (await apiRequest.call(this, 'GET', `/invoices/${id}`, { itemIndex: i })) as IDataObject;
				const replayed = Object.entries(created.headers).some(([k, v]) => k.toLowerCase() === 'idempotent-replayed' && String(v).toLowerCase() === 'true');
				if (replayed) invoice = await current();
				if (invoice.status === 'created') {
					const to = (this.getNodeParameter('sendTo', i, '') as string).trim();
					const sent = (await apiRequest.call(this, 'POST', `/invoices/${id}/send`, {
						body: { channel: this.getNodeParameter('sendChannel', i, 'auto') as string, ...(to ? { to } : {}) },
						passCodes: ['ALREADY_SENT'],
						itemIndex: i,
					})) as IDataObject;
					invoice = sent.apiError === 'ALREADY_SENT' ? await current() : sent;
				}
			}
			const result: INodeExecutionData = { json: invoice };
			const download = this.getNodeParameter('downloadFiles', i, 'main') as string;
			if (download !== 'none') result.binary = await invoiceBinaries.call(this, invoice, download === 'both', i);
			return [result];
		}
		const id = encodeURIComponent(this.getNodeParameter('invoiceId', i) as string);
		if (operation === 'get') return one(await apiRequest.call(this, 'GET', `/invoices/${id}`, { itemIndex: i }));
		if (operation === 'recordPayment') {
			const reference = (this.getNodeParameter('paymentReference', i, '') as string).trim();
			const date = day(this.getNodeParameter('paymentDate', i, '') as string);
			const body = { amount: amount(this.getNodeParameter('paymentAmount', i) as string), ...(date ? { date } : {}), ...(reference ? { reference } : {}) };
			const key = paymentKey(reference);
			const headers = key ? { 'Idempotency-Key': key } : undefined;
			return one(await apiRequest.call(this, 'POST', `/invoices/${id}/payments`, { body, headers, itemIndex: i }));
		}
		if (operation === 'cancel') {
			const reason = (this.getNodeParameter('cancelReason', i, '') as string).trim();
			const number = (this.getNodeParameter('cancelNumber', i, '') as string).trim();
			return one(await apiRequest.call(this, 'POST', `/invoices/${id}/credit-notes`, { body: { ...(reason ? { reason } : {}), ...(number ? { number } : {}) }, itemIndex: i }));
		}
		if (operation === 'sendReminder') {
			const stage = this.getNodeParameter('reminderStage', i, 0) as number;
			return one(await apiRequest.call(this, 'POST', `/invoices/${id}/reminders`, { body: stage ? { stage } : {}, itemIndex: i }));
		}
		if (operation === 'send') {
			const to = (this.getNodeParameter('to', i, '') as string).trim();
			const channel = this.getNodeParameter('channel', i, 'auto') as string;
			return one(await apiRequest.call(this, 'POST', `/invoices/${id}/send`, { body: { channel, ...(to ? { to } : {}) }, itemIndex: i }));
		}
		if (operation === 'download') {
			const file = this.getNodeParameter('file', i) as string;
			const res = (await apiRequest.call(this, 'GET', `/invoices/${id}/${file}`, { file: true, itemIndex: i })) as FileResponse;
			const ext = file === 'report' ? 'json' : file;
			const prop = this.getNodeParameter('binaryPropertyOut', i) as string;
			return [{
				json: item.json,
				binary: { [prop]: await this.helpers.prepareBinaryData(res.body, fileNameOf(res.headers, `${id}.${ext}`), MIME[ext]) },
			}];
		}
		if (operation === 'getAll') {
			const returnAll = this.getNodeParameter('returnAll', i) as boolean;
			const limit = returnAll ? undefined : (this.getNodeParameter('limit', i) as number);
			const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
			const rows = await apiRequestAll.call(this, '/invoices', filters, limit, i);
			return rows.map((json) => ({ json }));
		}
	}

	if (resource === 'file') {
		const prop = this.getNodeParameter('binaryPropertyName', i) as string;
		this.helpers.assertBinaryData(i, prop);
		const bytes = await this.helpers.getBinaryDataBuffer(i, prop);
		if (operation === 'validate') {
			const res = (await apiRequest.call(this, 'POST', '/validate', { body: bytes, binaryBody: true, itemIndex: i })) as IDataObject;
			if (this.getNodeParameter('failOnInvalid', i, false) && res.valid === false) {
				const findings = ((res.findings ?? []) as IDataObject[]).filter((f) => f.level === 'error');
				throw new NodeOperationError(this.getNode(), `${res.headline ?? 'The e-invoice is not valid.'}`, {
					itemIndex: i,
					description: findings
						.slice(0, 20)
						.map((f) => `• ${f.code ? `[${f.code}] ` : ''}${f.title}${f.helpUrl ? ` → ${f.helpUrl}` : ''}`)
						.join('\n'),
				});
			}
			return one(res);
		}
		if (operation === 'read') {
			const validate = this.getNodeParameter('validate', i, true) as boolean;
			return one(await apiRequest.call(this, 'POST', '/incoming', { body: bytes, binaryBody: true, qs: validate ? { validate: 'true' } : undefined, itemIndex: i }));
		}
		if (operation === 'convert') {
			const to = this.getNodeParameter('to', i) as string;
			const res = (await apiRequest.call(this, 'POST', '/convert', { body: bytes, binaryBody: true, qs: { to }, file: true, itemIndex: i })) as FileResponse;
			const ext = to === 'xrechnung' ? 'xml' : 'pdf';
			const outProp = this.getNodeParameter('binaryPropertyOut', i) as string;
			return [{
				json: { ...item.json, validation: res.headers['x-rechnungsrabe-validation'] ?? null },
				binary: {
					...(item.binary ?? {}),
					[outProp]: await this.helpers.prepareBinaryData(res.body, fileNameOf(res.headers, `converted.${ext}`), MIME[ext]),
				},
			}];
		}
	}

	if (resource === 'received') {
		if (operation === 'getAll') {
			const returnAll = this.getNodeParameter('returnAll', i) as boolean;
			const limit = returnAll ? undefined : (this.getNodeParameter('limit', i) as number);
			const since = this.getNodeParameter('since', i, '') as string;
			const rows = await apiRequestAll.call(this, '/received', since ? { since: new Date(since).toISOString() } : {}, limit, i);
			return rows.map((json) => ({ json }));
		}
		const id = encodeURIComponent(this.getNodeParameter('receivedId', i) as string);
		if (operation === 'get') return one(await apiRequest.call(this, 'GET', `/received/${id}`, { itemIndex: i }));
		if (operation === 'download') {
			const file = this.getNodeParameter('file', i) as string;
			const res = (await apiRequest.call(this, 'GET', `/received/${id}/${file}`, { file: true, itemIndex: i })) as FileResponse;
			const type = (res.headers['content-type'] ?? 'application/octet-stream').split(';')[0];
			const ext = type.includes('pdf') ? 'pdf' : 'xml';
			const prop = this.getNodeParameter('binaryPropertyOut', i) as string;
			return [{ json: item.json, binary: { [prop]: await this.helpers.prepareBinaryData(res.body, fileNameOf(res.headers, `${id}.${ext}`), type) } }];
		}
	}

	if (resource === 'customer' || resource === 'product') {
		const path = resource === 'customer' ? '/customers' : '/products';
		if (operation === 'create') {
			const a = this.getNodeParameter('additionalFields', i, {}) as IDataObject;
			const name = this.getNodeParameter('name', i) as string;
			const body = resource === 'customer' ? customerBody(name, a) : productBody(name, a);
			return one(await apiRequest.call(this, 'POST', path, { body, itemIndex: i }));
		}
		if (operation === 'getAll') {
			const returnAll = this.getNodeParameter('returnAll', i) as boolean;
			const limit = returnAll ? undefined : (this.getNodeParameter('limit', i) as number);
			const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
			const rows = await apiRequestAll.call(this, path, filters, limit, i);
			return rows.map((json) => ({ json }));
		}
		const rid = encodeURIComponent(this.getNodeParameter('recordId', i) as string);
		if (operation === 'get') return one(await apiRequest.call(this, 'GET', `${path}/${rid}`, { itemIndex: i }));
		if (operation === 'delete') return one(await apiRequest.call(this, 'DELETE', `${path}/${rid}`, { itemIndex: i }));
	}
	if (resource === 'recurring') {
		if (operation === 'create') {
			const o = this.getNodeParameter('recurringOptions', i, {}) as IDataObject;
			const template = recurringTemplate.call(this, i);
			const body: IDataObject = {
				interval: this.getNodeParameter('interval', i) as string,
				intervalCount: this.getNodeParameter('intervalCount', i, 1) as number,
				startDate: day(this.getNodeParameter('startDate', i) as string),
				period: this.getNodeParameter('period', i, 'current') as string,
				send: this.getNodeParameter('send', i, false) as boolean,
				daysUntilDue: o.daysUntilDue ?? 14,
				invoice: template,
			};
			const end = day(o.endDate as string);
			if (end) body.endDate = end;
			if (o.externalId) body.externalId = o.externalId;
			const key = String(o.idempotencyKey ?? '').trim();
			return one(await apiRequest.call(this, 'POST', '/recurring-invoices', { body, headers: key ? { 'Idempotency-Key': key } : undefined, itemIndex: i }));
		}
		if (operation === 'getAll') {
			const returnAll = this.getNodeParameter('returnAll', i) as boolean;
			const limit = returnAll ? undefined : (this.getNodeParameter('limit', i) as number);
			const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
			const rows = await apiRequestAll.call(this, '/recurring-invoices', filters, limit, i);
			return rows.map((json) => ({ json }));
		}
		const rid = encodeURIComponent(this.getNodeParameter('recurringId', i) as string);
		const path = `/recurring-invoices/${rid}`;
		if (operation === 'get') return one(await apiRequest.call(this, 'GET', path, { itemIndex: i }));
		if (operation === 'pause') return one(await apiRequest.call(this, 'POST', path, { body: { status: 'paused' }, itemIndex: i }));
		if (operation === 'resume') return one(await apiRequest.call(this, 'POST', path, { body: { status: 'active' }, itemIndex: i }));
		if (operation === 'end') return one(await apiRequest.call(this, 'DELETE', path, { itemIndex: i }));
		if (operation === 'run') return one(await apiRequest.call(this, 'POST', `${path}/run`, { itemIndex: i }));
	}

	if (resource === 'lookup') {
		if (operation === 'vatId') {
			return one(await apiRequest.call(this, 'POST', '/vat-ids/check', { body: { vatId: this.getNodeParameter('vatId', i) as string }, itemIndex: i }));
		}
		if (operation === 'leitwegId') {
			return one(await apiRequest.call(this, 'POST', '/leitweg-ids/check', { body: { leitwegId: this.getNodeParameter('leitwegId', i) as string }, itemIndex: i }));
		}
		if (operation === 'unit') {
			return one(await apiRequest.call(this, 'GET', '/units', { qs: { q: this.getNodeParameter('unit', i) as string }, itemIndex: i }));
		}
		if (operation === 'peppol') {
			const by = this.getNodeParameter('peppolBy', i) as string;
			return one(await apiRequest.call(this, 'POST', '/peppol/lookup', { body: { [by]: this.getNodeParameter('peppolValue', i) as string }, itemIndex: i }));
		}
	}

	throw new NodeOperationError(this.getNode(), `Unsupported operation "${operation}" for resource "${resource}"`, { itemIndex: i });
}

function invoiceBody(this: IExecuteFunctions, i: number): IDataObject {
	if (this.getNodeParameter('inputMode', i, 'fields') === 'json') {
		const raw = this.getNodeParameter('invoiceJson', i);
		if (typeof raw === 'object' && raw !== null) return raw as IDataObject;
		try {
			return JSON.parse(String(raw)) as IDataObject;
		} catch {
			throw new NodeOperationError(this.getNode(), 'Invoice JSON is not valid JSON', { itemIndex: i });
		}
	}
	const lines = (this.getNodeParameter('lineItems.line', i, []) as IDataObject[]).map((l) => {
		const line = { ...l };
		if (line.discount === 0) delete line.discount; // 0 = no discount
		return line;
	});
	const additional = { ...(this.getNodeParameter('additionalFields', i, {}) as IDataObject) };
	if (additional.prepaidAmount === 0) delete additional.prepaidAmount;
	const p = (name: string) => (this.getNodeParameter(name, i, '') as string) || undefined;
	return invoiceFromFields({
		number: this.getNodeParameter('number', i) as string,
		type: p('type'),
		issueDate: day(p('issueDate')),
		dueDate: day(p('dueDate')),
		buyerName: this.getNodeParameter('buyerName', i) as string,
		buyerEmail: p('buyerEmail'),
		buyerVatId: p('buyerVatId'),
		buyerStreet: p('buyerStreet'),
		buyerPostcode: p('buyerPostcode'),
		buyerCity: p('buyerCity'),
		buyerCountry: p('buyerCountry'),
		buyerReference: p('buyerReference'),
		lines,
		additional,
	});
}

/** Template of a recurring invoice: JSON, without the fields the schedule sets. */
function recurringTemplate(this: IExecuteFunctions, i: number): IDataObject {
	const raw = this.getNodeParameter('templateJson', i);
	let t: unknown = raw;
	if (typeof raw !== 'object' || raw === null) {
		try {
			t = JSON.parse(String(raw));
		} catch {
			throw new NodeOperationError(this.getNode(), 'Invoice Template JSON is not valid JSON', { itemIndex: i });
		}
	}
	if (typeof t !== 'object' || t === null || Array.isArray(t)) {
		throw new NodeOperationError(this.getNode(), 'Invoice Template JSON must be an object', { itemIndex: i });
	}
	return t as IDataObject;
}

/** Created invoice → binary data: test keys return the files inline, live keys as download links. */
async function invoiceBinaries(this: IExecuteFunctions, invoice: IDataObject, both: boolean, i: number) {
	const format = invoice.format as string;
	const wanted = both ? ['pdf', 'xml'] : [format === 'xrechnung' ? 'xml' : 'pdf'];
	const content = invoice.content as Record<string, { base64?: string }> | undefined;
	const binary: Record<string, Awaited<ReturnType<IExecuteFunctions['helpers']['prepareBinaryData']>>> = {};
	for (const kind of wanted) {
		if (kind === 'pdf' && format === 'xrechnung') continue; // XRechnung has no PDF
		const name = `${String(invoice.number ?? 'invoice').replace(/[^\w.-]+/g, '_')}.${kind}`;
		let bytes: Buffer;
		if (content?.[kind]?.base64) {
			bytes = Buffer.from(content[kind].base64 as string, 'base64');
		} else if (invoice.id) {
			bytes = ((await apiRequest.call(this, 'GET', `/invoices/${encodeURIComponent(invoice.id as string)}/${kind}`, { file: true, itemIndex: i })) as FileResponse).body;
		} else {
			continue;
		}
		binary[kind] = await this.helpers.prepareBinaryData(bytes, name, MIME[kind]);
	}
	if (content) delete invoice.content; // large base64 stays out of the JSON once it is binary
	return binary;
}
