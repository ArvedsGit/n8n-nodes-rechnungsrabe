import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { apiRequest, verifySignature, WEBHOOK_EVENTS } from './GenericFunctions';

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
				const url = this.getNodeWebhookUrl('default');
				const events = [...(this.getNodeParameter('events') as string[])].sort();
				const list = (await apiRequest.call(this, 'GET', '/webhooks')) as { data?: IDataObject[] };
				const hook = (list.data ?? []).find((w) => w.id === data.webhookId);
				const same = hook && hook.url === url && JSON.stringify([...((hook.events as string[]) ?? [])].sort()) === JSON.stringify(events);
				if (same && data.webhookSecret) return true;
				if (hook) await apiRequest.call(this, 'DELETE', `/webhooks/${encodeURIComponent(data.webhookId)}`).catch(() => undefined);
				delete data.webhookId;
				delete data.webhookSecret;
				return false;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const url = this.getNodeWebhookUrl('default') as string;
				if (!url.startsWith('https://')) {
					throw new NodeOperationError(
						this.getNode(),
						'Rechnungsrabe only sends events to https addresses reachable from the internet. Set WEBHOOK_URL of your n8n instance to a public https address (or use a tunnel).',
					);
				}
				const events = this.getNodeParameter('events') as string[];
				const res = (await apiRequest.call(this, 'POST', '/webhooks', {
					body: { url, events, description: `n8n: ${this.getWorkflow().name ?? this.getWorkflow().id ?? ''}`.slice(0, 200) },
				})) as IDataObject;
				const data = this.getWorkflowStaticData('node') as HookData;
				data.webhookId = res.id as string;
				data.webhookSecret = res.secret as string;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const data = this.getWorkflowStaticData('node') as HookData;
				if (data.webhookId) {
					try {
						await apiRequest.call(this, 'DELETE', `/webhooks/${encodeURIComponent(data.webhookId)}`);
					} catch (e) {
						const status = Number((e as NodeApiError).httpCode);
						if (status !== 404) return false;
					}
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
