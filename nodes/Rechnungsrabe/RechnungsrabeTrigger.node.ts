import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { apiRequest, hookDescription, hookMarker, listPage, verifySignature, WEBHOOK_EVENTS } from './GenericFunctions';

/** Removes a webhook. Only "not found" (404, already gone) is ignored; every other error is thrown. */
async function deleteWebhook(this: IHookFunctions, id: string): Promise<void> {
	try {
		await apiRequest.call(this, 'DELETE', `/webhooks/${encodeURIComponent(id)}`);
	} catch (error) {
		if (httpStatus(error) === 404) return;
		// apiRequest already throws a NodeApiError; wrapping it again returns it unchanged
		throw new NodeApiError(this.getNode(), error as JsonObject);
	}
}

/** Validate the replacement before changing the registration. The API requires a public HTTPS domain. */
function targetUrl(ctx: IHookFunctions): string {
	const raw = ctx.getNodeWebhookUrl('default');
	const url = typeof raw === 'string' ? raw.trim() : '';
	const parsed = URL.canParse(url) ? new URL(url) : undefined;
	const host = parsed?.hostname.replace(/\.$/, '') ?? '';
	if (!parsed || url.length > 500 || !/^https:\/\//i.test(url) || /[\s\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069\uFFFE\uFFFF\\]/u.test(url) ||
		parsed.username || parsed.password || parsed.hash || parsed.port || !host.includes('.') ||
		/^\d+\.\d+\.\d+\.\d+$/.test(host) ||
		/(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example)$/.test(host)) {
		throw new NodeOperationError(ctx.getNode(),
			'Please set WEBHOOK_URL to a valid public HTTPS address for n8n on the default port 443 (no other port, no IP address, no user or password).');
	}
	return url;
}

/** Same target address (the API stores it in canonical spelling). */
function sameUrl(stored: unknown, url: string): boolean {
	if (typeof stored !== 'string') return false;
	try {
		return new URL(stored).href === new URL(url).href;
	} catch {
		return stored === url;
	}
}

function httpStatus(error: unknown): number | undefined {
	const e = error as { httpCode?: string | number | null; response?: { status?: number }; cause?: { response?: { status?: number } } };
	const status = Number(e?.httpCode ?? e?.response?.status ?? e?.cause?.response?.status);
	return Number.isFinite(status) ? status : undefined;
}

interface HookData {
	webhookId?: string;
	webhookSecret?: string;
}

export class RechnungsrabeTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Rechnungsrabe Trigger',
		name: 'rechnungsrabeTrigger',
		icon: { light: 'file:rechnungsrabe.svg', dark: 'file:rechnungsrabe.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts the workflow on Rechnungsrabe events: invoice created or sent, delivery status, invoice received, payment received',
		defaults: { name: 'Rechnungsrabe Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'rechnungsrabeApi', required: true }],
		webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' }],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				options: WEBHOOK_EVENTS,
				default: ['received.created'],
				required: true,
			},
			{
				displayName: 'Output',
				name: 'output',
				type: 'options',
				options: [
					{ name: 'Event Data Only', value: 'data', description: 'The invoice or payment of the event, plus "event" and "eventId"' },
					{ name: 'Full Event', value: 'event', description: 'The event as sent: ID, type, createdAt, data' },
				],
				default: 'data',
				required: true,
			},
			{
				displayName:
					'Triggers need a live API key (rr_live_…) and an n8n address reachable over HTTPS from the internet. Every event is signed; unsigned or forged calls are ignored.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const data = this.getWorkflowStaticData('node') as HookData;
				if (!data.webhookId) return false;
				const url = targetUrl(this);
				const events = [...(this.getNodeParameter('events') as string[])].sort();
				// a broken list is an error: as "empty" the webhook was created a second time (review round 2, 4-F18)
				const hook = listPage(this, await apiRequest.call(this, 'GET', '/webhooks')).find((w) => w.id === data.webhookId);
				const same = hook && sameUrl(hook.url, url) && JSON.stringify([...((hook.events as string[]) ?? [])].sort()) === JSON.stringify(events);
				if (same && typeof data.webhookSecret === 'string' && /^\S+$/.test(data.webhookSecret)) return true;
				// a failed removal must not go unnoticed: otherwise the old webhook keeps sending next to the new one
				if (hook) await deleteWebhook.call(this, data.webhookId);
				delete data.webhookId;
				delete data.webhookSecret;
				return false;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const url = targetUrl(this);
				const events = this.getNodeParameter('events') as string[];
				const body = { url, events, description: hookDescription(String(this.getWorkflow().name ?? this.getWorkflow().id ?? ''), url) };
				let res = (await apiRequest.call(this, 'POST', '/webhooks', { body, passCodes: ['WEBHOOK_DUPLICATE'] })) as IDataObject;
				if (res?.apiError === 'WEBHOOK_DUPLICATE') {
					// review round 7, 4-F09: the answer of an earlier activation (id + secret) was lost. Without its secret
					// no event could be checked, so this node's orphan is replaced (new secret). Only a hook that carries
					// this node's marker is the orphan: a hook set up by hand on the same address keeps its events and
					// secret, the activation stops with a conflict (review round 7, finding G12).
					const onUrl = listPage(this, await apiRequest.call(this, 'GET', '/webhooks')).find((w) => sameUrl(w.url, url));
					if (!onUrl || typeof onUrl.id !== 'string') {
						throw new NodeOperationError(this.getNode(), 'Rechnungsrabe reports a webhook for this address, but it is not in the webhook list. Please try again later.');
					}
					if (typeof onUrl.description !== 'string' || !onUrl.description.includes(hookMarker(url))) {
						throw new NodeOperationError(
							this.getNode(),
							`A webhook for this n8n address already exists in Rechnungsrabe (${onUrl.id}) and was not created by this node. It is left unchanged. Remove it in Rechnungsrabe or use another workflow.`,
						);
					}
					await deleteWebhook.call(this, onUrl.id);
					res = (await apiRequest.call(this, 'POST', '/webhooks', { body })) as IDataObject;
				}
				if (typeof res?.id !== 'string' || !/^\S+$/.test(res.id) ||
					typeof res.secret !== 'string' || !/^\S+$/.test(res.secret)) {
					throw new NodeOperationError(this.getNode(), 'Rechnungsrabe returned incomplete registration data (webhook ID or secret missing). Please try activating again.');
				}
				const data = this.getWorkflowStaticData('node') as HookData;
				data.webhookId = res.id;
				data.webhookSecret = res.secret;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const data = this.getWorkflowStaticData('node') as HookData;
				if (data.webhookId) {
					await deleteWebhook.call(this, data.webhookId);
				}
				delete data.webhookId;
				delete data.webhookSecret;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject() as unknown as { rawBody?: Buffer; body: IDataObject };
		const data = this.getWorkflowStaticData('node') as HookData;
		const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
		const header = this.getHeaderData()['rechnungsrabe-signature'] as string | undefined;
		if (!data.webhookSecret || !verifySignature(data.webhookSecret, header, raw, Math.floor(Date.now() / 1000))) {
			// 401 = Rechnungsrabe retries later; a forged call starts nothing
			this.getResponseObject().status(401).send('invalid signature');
			return { noWebhookResponse: true };
		}
		const event = req.body as { id?: string; type?: string; createdAt?: string; data?: IDataObject };
		if (event.type === 'webhook.test') return { workflowData: [this.helpers.returnJsonArray([event as IDataObject])] };
		const output = this.getNodeParameter('output', 'data') as string;
		const json: IDataObject = output === 'event'
			? (event as IDataObject)
			: { ...(event.data ?? {}), event: event.type, eventId: event.id, eventCreatedAt: event.createdAt };
		return { workflowData: [this.helpers.returnJsonArray([json])] };
	}
}
