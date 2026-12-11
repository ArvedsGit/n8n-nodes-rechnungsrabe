import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export class RechnungsrabeApi implements ICredentialType {
	name = 'rechnungsrabeApi';

	displayName = 'Rechnungsrabe API';

	icon: Icon = { light: 'file:rechnungsrabe.svg', dark: 'file:rechnungsrabe.dark.svg' };

	documentationUrl = 'https://rechnungsrabe.de/api#schluessel';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'rr_live_…',
			description:
				'Key from rechnungsrabe.de/konto (or the Rechnungsrabe app settings in HubSpot). Test keys (rr_test_…) work in the sandbox: test invoices are kept for 7 days, sending is only simulated.',
		},
		{
			displayName: 'Language of Messages',
			name: 'language',
			type: 'options',
			options: [
				{ name: 'German', value: 'de' },
				{ name: 'English', value: 'en' },
			],
			default: 'de',
			description: 'Language of error messages and validation findings',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.rechnungsrabe.de/v1',
			description:
				'Only change this to call the API directly in Frankfurt (see rechnungsrabe.de/api)',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
				'Accept-Language': '={{$credentials.language}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(/\\/$/, "")}}',
			url: '/me',
		},
	};
}
