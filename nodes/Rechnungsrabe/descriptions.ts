import type { INodeProperties } from 'n8n-workflow';

const show = (resource: string, operation: string[]) => ({ show: { resource: [resource], operation } });

export const resourceProperty: INodeProperties = {
	displayName: 'Resource',
	name: 'resource',
	type: 'options',
	noDataExpression: true,
	options: [
		{ name: 'Customer', value: 'customer', description: 'Saved customers to use in invoices' },
		{ name: 'E-Invoice', value: 'invoice', description: 'Create, check and send your own e-invoices' },
		{ name: 'E-Invoice File', value: 'file', description: 'Validate, read or convert any ZUGFeRD/XRechnung file' },
		{ name: 'Lookup', value: 'lookup', description: 'Check VAT IDs, Leitweg-IDs, unit codes and Peppol reachability' },
		{ name: 'Product', value: 'product', description: 'Saved products and services with price, unit and VAT rate' },
		{ name: 'Received Invoice', value: 'received', description: 'Invoices your account received (Peppol, e-mail)' },
		{ name: 'Recurring Invoice', value: 'recurring', description: 'Schedules that create (and optionally send) an e-invoice every week, month, quarter or year' },
	],
	default: 'invoice',
};

// ---------------------------------------------------------------------------------------------
// E-Invoice
// ---------------------------------------------------------------------------------------------

export const invoiceOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['invoice'] } },
	options: [
		{ name: 'Cancel', value: 'cancel', description: 'Cancel an e-invoice in full with a credit note (381)', action: 'Cancel an e invoice' },
		{ name: 'Check', value: 'check', description: 'Check invoice data without creating anything (free)', action: 'Check invoice data' },
		{ name: 'Create', value: 'create', description: 'Create a valid ZUGFeRD or XRechnung e-invoice, optionally send it', action: 'Create an e invoice' },
		{ name: 'Download File', value: 'download', description: 'Download the PDF, XML or validation report', action: 'Download an e invoice file' },
		{ name: 'Get', value: 'get', description: 'Get one e-invoice', action: 'Get an e invoice' },
		{ name: 'Get Many', value: 'getAll', description: 'List e-invoices, newest first', action: 'Get many e invoices' },
		{ name: 'Preview', value: 'preview', description: 'Render a preview PDF (number VORSCHAU-…) without saving or counting anything', action: 'Preview an e invoice' },
		{ name: 'Record Payment', value: 'recordPayment', description: 'Mark an e-invoice as (partly) paid', action: 'Record a payment' },
		{ name: 'Send', value: 'send', description: 'Send an e-invoice by e-mail or Peppol', action: 'Send an e invoice' },
		{ name: 'Send Reminder', value: 'sendReminder', description: 'Send the next payment reminder or dunning letter by e-mail', action: 'Send a payment reminder' },
	],
	default: 'create',
};

const INVOICE_TYPES = [
	{ name: 'Commercial Invoice (380)', value: '380' },
	{ name: 'Credit Note (381)', value: '381' },
	{ name: 'Corrected Invoice (384)', value: '384' },
	{ name: 'Partial Invoice (326)', value: '326' },
	{ name: 'Partial Construction Invoice (875)', value: '875' },
	{ name: 'Partial Final Construction Invoice (876)', value: '876' },
	{ name: 'Final Construction Invoice (877)', value: '877' },
];

const createOrCheck = ['create', 'check', 'preview'];

export const channelProperty = (displayOptions: INodeProperties['displayOptions']): INodeProperties => ({
	displayName: 'Channel',
	name: 'channel',
	type: 'options',
	options: [
		{ name: 'Automatic (Peppol if Reachable, Else E-Mail)', value: 'auto' },
		{ name: 'E-Mail', value: 'email' },
		{ name: 'Peppol', value: 'peppol' },
	],
	default: 'auto',
	displayOptions,
	description: 'Automatic uses Peppol when your account has Peppol and the buyer is reachable there, otherwise e-mail',
});

export const invoiceFields: INodeProperties[] = [
	{
		displayName: 'Input Mode',
		name: 'inputMode',
		type: 'options',
		options: [
			{ name: 'Fields', value: 'fields', description: 'Fill in buyer and line items below' },
			{ name: 'JSON', value: 'json', description: 'Full API request (all fields, see rechnungsrabe.de/api)' },
		],
		default: 'fields',
		displayOptions: show('invoice', createOrCheck),
	},
	{
		displayName: 'Invoice JSON',
		name: 'invoiceJson',
		type: 'json',
		default: '{\n  "number": "RE-2027-0001",\n  "buyer": { "name": "Example GmbH", "address": { "line1": "Street 1", "postcode": "10115", "city": "Berlin", "country": "DE" } },\n  "lines": [{ "name": "Consulting", "quantity": "1", "unit": "HUR", "unitPrice": "100.00", "vatRate": "19" }]\n}',
		required: true,
		displayOptions: { show: { resource: ['invoice'], operation: createOrCheck, inputMode: ['json'] } },
		description: 'Request body of POST /v1/invoices',
	},
	...fieldModeProperties(),
	{
		displayName: 'Send After Creating',
		name: 'sendAfterCreate',
		type: 'boolean',
		default: false,
		displayOptions: show('invoice', ['create']),
		description: 'Whether to send the e-invoice right away (live keys and a paid plan only)',
	},
	{ ...channelProperty({ show: { resource: ['invoice'], operation: ['create'], sendAfterCreate: [true] } }), name: 'sendChannel' },
	{
		displayName: 'Recipient E-Mail',
		name: 'sendTo',
		type: 'string',
		placeholder: 'invoices@buyer.example',
		default: '',
		displayOptions: { show: { resource: ['invoice'], operation: ['create'], sendAfterCreate: [true] } },
		description: 'Leave empty to use the buyer e-mail of the invoice',
	},
	{
		displayName: 'Download Files',
		name: 'downloadFiles',
		type: 'options',
		options: [
			{ name: 'None', value: 'none' },
			{ name: 'PDF (or XML for XRechnung)', value: 'main' },
			{ name: 'PDF and XML', value: 'both' },
		],
		default: 'main',
		displayOptions: show('invoice', ['create']),
		description: 'Attach the created files as binary data for the next nodes (e.g. upload to cloud storage)',
	},
	{
		displayName: 'Idempotency Key',
		name: 'idempotencyKey',
		type: 'string',
		default: '',
		displayOptions: show('invoice', ['create']),
		description: 'Same key and same data within 24 h returns the first result instead of creating a second invoice. Use e.g. the order ID.',
	},

	// get / send / download
	{
		displayName: 'Invoice ID',
		name: 'invoiceId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: show('invoice', ['get', 'send', 'download', 'cancel', 'recordPayment', 'sendReminder']),
	},
	{ displayName: 'Amount', name: 'paymentAmount', type: 'string', required: true, default: '', placeholder: '1785.00', displayOptions: show('invoice', ['recordPayment']), description: 'Gross amount received; partial payments are fine' },
	{ displayName: 'Payment Date', name: 'paymentDate', type: 'dateTime', default: '', displayOptions: show('invoice', ['recordPayment']), description: 'Empty = today' },
	{ displayName: 'Reference', name: 'paymentReference', type: 'string', default: '', displayOptions: show('invoice', ['recordPayment']), description: 'E.g. the Stripe payment ID. The same reference is recorded only once within 24 h.' },
	{ displayName: 'Reason', name: 'cancelReason', type: 'string', default: '', displayOptions: show('invoice', ['cancel']), description: 'Shown on the credit note' },
	{ displayName: 'Credit Note Number', name: 'cancelNumber', type: 'string', default: '', displayOptions: show('invoice', ['cancel']), description: 'Empty = next number from your number series' },
	{
		displayName: 'Stage',
		name: 'reminderStage',
		type: 'options',
		options: [
			{ name: 'Next Stage', value: 0 },
			{ name: 'Payment Reminder', value: 1 },
			{ name: '1st Dunning Letter', value: 2 },
			{ name: '2nd Dunning Letter', value: 3 },
		],
		default: 0,
		displayOptions: show('invoice', ['sendReminder']),
	},
	channelProperty(show('invoice', ['send'])),
	{
		displayName: 'Recipient',
		name: 'to',
		type: 'string',
		default: '',
		displayOptions: show('invoice', ['send']),
		description: 'E-mail address (empty = buyer e-mail of the invoice). For channel Peppol: Peppol ID like 0204:991-12345-73 (empty = from Leitweg-ID or VAT ID).',
	},
	{
		displayName: 'File',
		name: 'file',
		type: 'options',
		options: [
			{ name: 'PDF (ZUGFeRD)', value: 'pdf' },
			{ name: 'XML', value: 'xml' },
			{ name: 'Validation Report', value: 'report' },
		],
		default: 'pdf',
		displayOptions: show('invoice', ['download']),
	},
	binaryPropertyOut(show('invoice', ['download', 'preview'])),

	// getAll
	...listProperties('invoice'),
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: show('invoice', ['getAll']),
		options: [
			{ displayName: 'Invoice Number', name: 'number', type: 'string', default: '' },
			{ displayName: 'External ID', name: 'externalId', type: 'string', default: '', description: 'Your own reference given when creating' },
		],
	},
];

function fieldModeProperties(): INodeProperties[] {
	const d = { show: { resource: ['invoice'], operation: createOrCheck, inputMode: ['fields'] } };
	return [
		{ displayName: 'Invoice Number', name: 'number', type: 'string', default: '', displayOptions: d, placeholder: 'RE-2027-0001', description: 'Empty = next number from the number series in your account' },
		{ displayName: 'Type', name: 'type', type: 'options', options: INVOICE_TYPES, default: '380', displayOptions: d },
		{ displayName: 'Issue Date', name: 'issueDate', type: 'dateTime', default: '', displayOptions: d, description: 'Empty = today' },
		{ displayName: 'Due Date', name: 'dueDate', type: 'dateTime', default: '', displayOptions: d, description: 'Empty = from the payment terms in your settings' },
		{ displayName: 'Buyer Name', name: 'buyerName', type: 'string', required: true, default: '', displayOptions: d },
		{ displayName: 'Buyer E-Mail', name: 'buyerEmail', type: 'string', placeholder: 'name@email.com', default: '', displayOptions: d, description: 'Also used as recipient when sending' },
		{ displayName: 'Buyer VAT ID', name: 'buyerVatId', type: 'string', default: '', displayOptions: d, placeholder: 'DE987654328' },
		{ displayName: 'Buyer Street', name: 'buyerStreet', type: 'string', default: '', displayOptions: d },
		{ displayName: 'Buyer Postcode', name: 'buyerPostcode', type: 'string', default: '', displayOptions: d },
		{ displayName: 'Buyer City', name: 'buyerCity', type: 'string', default: '', displayOptions: d },
		{ displayName: 'Buyer Country', name: 'buyerCountry', type: 'string', default: 'DE', displayOptions: d, description: 'Two-letter ISO code' },
		{
			displayName: 'Buyer Reference / Leitweg-ID',
			name: 'buyerReference',
			type: 'string',
			default: '',
			displayOptions: d,
			description: 'Leitweg-ID for public authorities (creates an XRechnung with format Automatic), otherwise any reference of the buyer',
		},
		{
			displayName: 'Line Items',
			name: 'lineItems',
			type: 'fixedCollection',
			typeOptions: { multipleValues: true, sortable: true },
			placeholder: 'Add Line Item',
			default: {},
			required: true,
			displayOptions: d,
			options: [
				{
					displayName: 'Line Item',
					name: 'line',
					values: [
						{
							displayName: 'Description',
							name: 'description',
							type: 'string',
							default: '',
						},
						{
							displayName: 'Discount (Amount)',
							name: 'discount',
							type: 'number',
							default: 0,
							description: 'Net discount on this line in currency units',
						},
						{
							displayName: 'Name',
							name: 'name',
							type: 'string',
							default: '',
						required:	true,
						},
						{
							displayName: 'Quantity',
							name: 'quantity',
							type: 'number',
							default: 1
						},
						{
							displayName: 'SKU',
							name: 'sku',
							type: 'string',
							default: '',
						},
						{
							displayName: 'Unit',
							name: 'unit',
							type: 'string',
							default: 'C62',
							description: 'UN/ECE code (C62 piece, HUR hour, DAY day, KGM kg	…) or a unit word such as \'piece\' or \'hour\' (German unit words are accepted too)',
						},
						{
							displayName: 'Unit Price (Net)',
							name: 'unitPrice',
							type: 'number',
							default: 0
						},
						{
							displayName: 'VAT Rate (%)',
							name: 'vatRate',
							type: 'string',
							default: '',
							placeholder: '19',
							description: 'Required (e.g. 19 or 7). With 0 % also set the VAT category. Can be left empty only when the line uses a saved product.'
						},
					],
				},
			],
		},
		{
			displayName: 'Additional Fields',
			name: 'additionalFields',
			type: 'collection',
			placeholder: 'Add Field',
			default: {},
			displayOptions: d,
			options: [
				{ displayName: 'Buyer Address Line 2', name: 'buyerAddressLine2', type: 'string', default: '' },
				{ displayName: 'Buyer Contact E-Mail', name: 'buyerContactEmail', type: 'string', placeholder: 'name@email.com', default: '' },
				{ displayName: 'Buyer Contact Name', name: 'buyerContactName', type: 'string', default: '' },
				{ displayName: 'Buyer Contact Phone', name: 'buyerContactPhone', type: 'string', default: '' },
				{ displayName: 'Buyer ID (Customer Number)', name: 'buyerId', type: 'string', default: '' },
				{ displayName: 'Contract Reference', name: 'contractReference', type: 'string', default: '' },
				{ displayName: 'Currency', name: 'currency', type: 'string', default: 'EUR', description: 'ISO 4217 code; other currencies than EUR need an exchange rate (use JSON mode)' },
				{ displayName: 'Delivery Date', name: 'deliveryDate', type: 'dateTime', default: '' },
				{ displayName: 'External ID', name: 'externalId', type: 'string', default: '', description: 'Your own reference (e.g. order ID), returned unchanged and searchable' },
				{
					displayName: 'Format',
					name: 'format',
					type: 'options',
					options: [
						{ name: 'Automatic', value: 'auto', description: 'XRechnung with a valid Leitweg-ID, otherwise ZUGFeRD' },
						{ name: 'XRechnung', value: 'xrechnung' },
						{ name: 'ZUGFeRD', value: 'zugferd' },
					],
					default: 'auto',
				},
				{
					displayName: 'Language',
					name: 'language',
					type: 'options',
					options: [
						{ name: 'German', value: 'de' },
						{ name: 'English', value: 'en' },
					],
					default: 'de',
					description: 'Language of the invoice PDF',
				},
				{ displayName: 'Notes', name: 'notes', type: 'string', typeOptions: { rows: 3 }, default: '', description: 'One note per line' },
				{ displayName: 'Order Reference', name: 'orderReference', type: 'string', default: '' },
				{ displayName: 'Payment Terms', name: 'paymentTerms', type: 'string', default: '', description: 'Empty = from your settings' },
				{ displayName: 'Preceding Invoice Date', name: 'precedingIssueDate', type: 'dateTime', default: '', description: 'For credit notes (381) and corrections (384)' },
				{ displayName: 'Preceding Invoice Number', name: 'precedingNumber', type: 'string', default: '', description: 'Required for credit notes (381) and corrections (384)' },
				{ displayName: 'Prepaid Amount', name: 'prepaidAmount', type: 'number', default: 0 },
				{ displayName: 'Service Period End', name: 'periodEnd', type: 'dateTime', default: '' },
				{ displayName: 'Service Period Start', name: 'periodStart', type: 'dateTime', default: '' },
				{ displayName: 'Skonto', name: 'skonto', type: 'string', default: '', placeholder: '2 % 10 Tage', description: 'Cash discount like "2 % 10 Tage"; "kein" switches off the skonto from your settings' },
				{
					displayName: 'Template',
					name: 'template',
					type: 'options',
					options: [
						{ name: 'Clean', value: 'clean' },
						{ name: 'Classic (DIN 5008)', value: 'klassisch' },
						{ name: 'Coloured', value: 'farbig' },
					],
					default: 'clean',
					description: 'PDF design; logo and accent colour come from your settings',
				},
			],
		},
	];
}

// ---------------------------------------------------------------------------------------------
// E-Invoice File
// ---------------------------------------------------------------------------------------------

export const fileOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['file'] } },
	options: [
		{ name: 'Convert', value: 'convert', description: 'Convert ZUGFeRD ↔ XRechnung or render a readable PDF', action: 'Convert an e invoice file' },
		{ name: 'Read', value: 'read', description: 'Read all data of an e-invoice (e.g. a received one) into JSON', action: 'Read an e invoice file' },
		{ name: 'Validate', value: 'validate', description: 'Validate with the official KoSIT rules and explain every finding', action: 'Validate an e invoice file' },
	],
	default: 'validate',
};

export const fileFields: INodeProperties[] = [
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		default: 'data',
		required: true,
		displayOptions: { show: { resource: ['file'] } },
		hint: 'The name of the input binary field containing the XML or PDF file',
	},
	{
		displayName: 'Also Validate',
		name: 'validate',
		type: 'boolean',
		default: true,
		displayOptions: show('file', ['read']),
		description: 'Whether to also run the KoSIT validation and return the findings',
	},
	{
		displayName: 'Fail on Invalid Invoice',
		name: 'failOnInvalid',
		type: 'boolean',
		default: false,
		displayOptions: show('file', ['validate']),
		description: 'Whether to stop the workflow when the file is not valid (otherwise check the field "valid")',
	},
	{
		displayName: 'Convert To',
		name: 'to',
		type: 'options',
		options: [
			{ name: 'Readable PDF Only', value: 'pdf' },
			{ name: 'XRechnung (XML)', value: 'xrechnung' },
			{ name: 'ZUGFeRD (PDF With XML)', value: 'zugferd' },
		],
		default: 'xrechnung',
		displayOptions: show('file', ['convert']),
	},
	binaryPropertyOut(show('file', ['convert'])),
];

// ---------------------------------------------------------------------------------------------
// Received Invoice
// ---------------------------------------------------------------------------------------------

export const receivedOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['received'] } },
	options: [
		{ name: 'Download File', value: 'download', description: 'Download the original file, the XML or a readable PDF', action: 'Download a received invoice file' },
		{ name: 'Get', value: 'get', action: 'Get a received invoice' },
		{ name: 'Get Many', value: 'getAll', action: 'Get many received invoices' },
	],
	default: 'getAll',
};

export const receivedFields: INodeProperties[] = [
	{
		displayName: 'Received Invoice ID',
		name: 'receivedId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: show('received', ['get', 'download']),
	},
	{
		displayName: 'File',
		name: 'file',
		type: 'options',
		options: [
			{ name: 'Original File', value: 'original' },
			{ name: 'Readable PDF', value: 'view' },
			{ name: 'XML', value: 'xml' },
		],
		default: 'original',
		displayOptions: show('received', ['download']),
	},
	binaryPropertyOut(show('received', ['download'])),
	...listProperties('received'),
	{
		displayName: 'Received After',
		name: 'since',
		type: 'dateTime',
		default: '',
		displayOptions: show('received', ['getAll']),
		description: 'Only invoices received after this time',
	},
];

// ---------------------------------------------------------------------------------------------
// Customer and Product (saved records, docs/API.md, section on saved customers and products)
// ---------------------------------------------------------------------------------------------

function recordOperations(resource: 'customer' | 'product', noun: string): INodeProperties {
	return {
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: [resource] } },
		options: [
			{ name: 'Create', value: 'create', description: `Save a ${noun} (checked like an invoice)`, action: `Create a ${noun}` },
			{ name: 'Delete', value: 'delete', description: `Delete a ${noun}; existing invoices stay unchanged`, action: `Delete a ${noun}` },
			{ name: 'Get', value: 'get', description: `Get one ${noun}`, action: `Get a ${noun}` },
			{ name: 'Get Many', value: 'getAll', description: `List ${noun}s, newest first`, action: `Get many ${noun}s` },
		],
		default: 'create',
	};
}
export const customerOperations = recordOperations('customer', 'customer');
export const productOperations = recordOperations('product', 'product');

const recordId = (resource: string): INodeProperties => ({
	displayName: 'ID',
	name: 'recordId',
	type: 'string',
	required: true,
	default: '',
	displayOptions: show(resource, ['get', 'delete']),
});

export const customerFields: INodeProperties[] = [
	recordId('customer'),
	{ displayName: 'Name', name: 'name', type: 'string', required: true, default: '', displayOptions: show('customer', ['create']) },
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: show('customer', ['create']),
		options: [
			{ displayName: 'City', name: 'city', type: 'string', default: '' },
			{ displayName: 'Country', name: 'country', type: 'string', default: 'DE', description: 'Two-letter ISO code' },
			{ displayName: 'Customer Number', name: 'number', type: 'string', default: '', description: 'Your own customer number (BT-46), unique' },
			{ displayName: 'E-Mail', name: 'email', type: 'string', placeholder: 'name@email.com', default: '' },
			{ displayName: 'External ID', name: 'externalId', type: 'string', default: '' },
			{ displayName: 'Invoice Language', name: 'language', type: 'options', options: [{ name: 'German', value: 'de' }, { name: 'English', value: 'en' }], default: 'de' },
			{ displayName: 'Leitweg-ID / Buyer Reference', name: 'buyerReference', type: 'string', default: '' },
			{ displayName: 'Postcode', name: 'postcode', type: 'string', default: '' },
			{ displayName: 'Street', name: 'street', type: 'string', default: '' },
			{ displayName: 'VAT ID', name: 'vatId', type: 'string', default: '', placeholder: 'DE987654328' },
		],
	},
	...listProperties('customer'),
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: show('customer', ['getAll']),
		options: [
			{ displayName: 'Customer Number', name: 'number', type: 'string', default: '' },
			{ displayName: 'E-Mail', name: 'email', type: 'string', placeholder: 'name@email.com', default: '' },
			{ displayName: 'External ID', name: 'externalId', type: 'string', default: '' },
		],
	},
];

export const productFields: INodeProperties[] = [
	recordId('product'),
	{ displayName: 'Name', name: 'name', type: 'string', required: true, default: '', displayOptions: show('product', ['create']) },
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: show('product', ['create']),
		options: [
			{ displayName: 'Description', name: 'description', type: 'string', default: '' },
			{ displayName: 'External ID', name: 'externalId', type: 'string', default: '' },
			{ displayName: 'SKU', name: 'sku', type: 'string', default: '', description: 'Your product number, unique' },
			{ displayName: 'Unit', name: 'unit', type: 'string', default: '', description: 'UN/ECE code (C62 piece, HUR hour, …) or a unit word such as "piece" or "hour"' },
			{ displayName: 'Unit Price (Net)', name: 'unitPrice', type: 'string', default: '', placeholder: '120.00' },
			{
				displayName: 'VAT Category',
				name: 'vatCategory',
				type: 'options',
				default: 'S',
				description: 'Needed with 0 % (Z, E, AE, K, G, O)',
				options: [{ name: 'AE – Reverse Charge', value: 'AE' }, { name: 'E – Exempt (Give the Reason)', value: 'E' }, { name: 'G – Export Outside the EU', value: 'G' }, { name: 'K – Intra-EU Supply', value: 'K' }, { name: 'O – Not Subject to VAT', value: 'O' }, { name: 'S – Standard Rate (19 % / 7 %)', value: 'S' }, { name: 'Z – Zero Rated', value: 'Z' }],
			},
			{ displayName: 'VAT Exemption Reason', name: 'vatExemptionReason', type: 'string', default: '', description: 'With category E: the legal reason, e.g. "Steuerfrei nach § 4 Nr. 14 UStG".' },
			{ displayName: 'VAT Rate (%)', name: 'vatRate', type: 'string', default: '', placeholder: '19', required: true, description: 'For example 19 or 7. With 0 % also set the VAT category.' },
		],
	},
	...listProperties('product'),
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: show('product', ['getAll']),
		options: [
			{ displayName: 'External ID', name: 'externalId', type: 'string', default: '' },
			{ displayName: 'SKU', name: 'sku', type: 'string', default: '' },
		],
	},
];

// ---------------------------------------------------------------------------------------------
// Recurring Invoice (docs/API.md, section on recurring invoices)
// ---------------------------------------------------------------------------------------------

export const recurringOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['recurring'] } },
	options: [
		{ name: 'Create', value: 'create', description: 'Create a schedule; number and dates are set on every run', action: 'Create a recurring invoice' },
		{ name: 'End', value: 'end', description: 'End the schedule for good; invoices already created stay', action: 'End a recurring invoice' },
		{ name: 'Get', value: 'get', action: 'Get a recurring invoice' },
		{ name: 'Get Many', value: 'getAll', action: 'Get many recurring invoices' },
		{ name: 'Pause', value: 'pause', description: 'No invoices until resumed', action: 'Pause a recurring invoice' },
		{ name: 'Resume', value: 'resume', description: 'Continue a paused schedule; missed dates are skipped', action: 'Resume a recurring invoice' },
		{ name: 'Run Now', value: 'run', description: 'Create the next invoice of the schedule right away', action: 'Run a recurring invoice now' },
	],
	default: 'create',
};

const recurringCreate = show('recurring', ['create']);

export const recurringFields: INodeProperties[] = [
	{
		displayName: 'Recurring Invoice ID',
		name: 'recurringId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: show('recurring', ['get', 'pause', 'resume', 'end', 'run']),
	},
	{
		displayName: 'Interval',
		name: 'interval',
		type: 'options',
		options: [
			{ name: 'Week', value: 'week' },
			{ name: 'Month', value: 'month' },
			{ name: 'Quarter', value: 'quarter' },
			{ name: 'Year', value: 'year' },
		],
		default: 'month',
		displayOptions: recurringCreate,
	},
	{ displayName: 'Every', name: 'intervalCount', type: 'number', typeOptions: { minValue: 1, maxValue: 12 }, default: 1, displayOptions: recurringCreate, description: 'E.g. 2 with interval Month = every two months.' },
	{ displayName: 'Start Date', name: 'startDate', type: 'dateTime', required: true, default: '', displayOptions: recurringCreate, description: 'Date of the first invoice (today or later)' },
	{
		displayName: 'Service Period',
		name: 'period',
		type: 'options',
		options: [
			{ name: 'Current Period (in Advance)', value: 'current' },
			{ name: 'Previous Period (in Arrears)', value: 'previous' },
			{ name: 'None (Delivery Date = Invoice Date)', value: 'none' },
		],
		default: 'current',
		displayOptions: recurringCreate,
	},
	{ displayName: 'Send Automatically', name: 'send', type: 'boolean', default: false, displayOptions: recurringCreate, description: 'Whether each invoice is sent right after it is created (live keys and a paid plan only)' },
	{
		displayName: 'Invoice Template JSON',
		name: 'templateJson',
		type: 'json',
		required: true,
		default: '{\n  "customer": "cus_…",\n  "lines": [{ "name": "Monthly retainer", "quantity": "1", "unit": "MON", "unitPrice": "500.00", "vatRate": "19" }]\n}',
		displayOptions: recurringCreate,
		description: 'Like the body of POST /v1/invoices, but without number, type, dates, period and references (the schedule sets them). Use "customer" (saved customer ID) or "buyer".',
	},
	{
		displayName: 'Additional Fields',
		name: 'recurringOptions',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: recurringCreate,
		options: [
			{ displayName: 'Days Until Due', name: 'daysUntilDue', type: 'number', typeOptions: { minValue: 0 }, default: 14 },
			{ displayName: 'End Date', name: 'endDate', type: 'dateTime', default: '', description: 'No invoices after this date' },
			{ displayName: 'External ID', name: 'externalId', type: 'string', default: '', description: 'Your own reference, e.g. the contract number' },
			{ displayName: 'Idempotency Key', name: 'idempotencyKey', type: 'string', default: '', description: 'Same key within 24 h returns the first schedule instead of creating a second one' },
		],
	},
	...listProperties('recurring'),
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: show('recurring', ['getAll']),
		options: [
			{
				displayName: 'Status',
				name: 'status',
				type: 'options',
				options: [
					{ name: 'Active', value: 'active' },
					{ name: 'Paused', value: 'paused' },
					{ name: 'Ended', value: 'ended' },
				],
				default: 'active',
			},
		],
	},
];

// ---------------------------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------------------------

export const lookupOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['lookup'] } },
	options: [
		{ name: 'Check Leitweg-ID', value: 'leitwegId', description: 'Format and check digit of a Leitweg-ID', action: 'Check a leitweg ID' },
		{ name: 'Check Peppol Reachability', value: 'peppol', description: 'Can the recipient receive XRechnung via Peppol?', action: 'Check peppol reachability' },
		{ name: 'Check VAT ID', value: 'vatId', description: 'Check digit and EU VIES status of a VAT ID', action: 'Check a VAT ID' },
		{ name: 'Find Unit Code', value: 'unit', description: 'Turn a unit word such as "hour" into the UN/ECE unit code', action: 'Find a unit code' },
	],
	default: 'vatId',
};

export const lookupFields: INodeProperties[] = [
	{ displayName: 'VAT ID', name: 'vatId', type: 'string', required: true, default: '', placeholder: 'DE987654328', displayOptions: show('lookup', ['vatId']) },
	{ displayName: 'Leitweg-ID', name: 'leitwegId', type: 'string', required: true, default: '', placeholder: '04011000-12345-03', displayOptions: show('lookup', ['leitwegId']) },
	{ displayName: 'Unit', name: 'unit', type: 'string', required: true, default: '', placeholder: 'hour', displayOptions: show('lookup', ['unit']) },
	{
		displayName: 'Look Up By',
		name: 'peppolBy',
		type: 'options',
		options: [
			{ name: 'VAT ID', value: 'vatId' },
			{ name: 'Leitweg-ID', value: 'leitwegId' },
			{ name: 'Peppol ID', value: 'participantId' },
		],
		default: 'vatId',
		displayOptions: show('lookup', ['peppol']),
	},
	{ displayName: 'Value', name: 'peppolValue', type: 'string', required: true, default: '', displayOptions: show('lookup', ['peppol']) },
];

// ---------------------------------------------------------------------------------------------

function binaryPropertyOut(displayOptions: INodeProperties['displayOptions']): INodeProperties {
	return {
		displayName: 'Put Output File in Field',
		name: 'binaryPropertyOut',
		type: 'string',
		default: 'data',
		required: true,
		displayOptions,
		hint: 'The name of the output binary field to put the file in',
	};
}

function listProperties(resource: string): INodeProperties[] {
	return [
		{
			displayName: 'Return All',
			name: 'returnAll',
			type: 'boolean',
			default: false,
			displayOptions: show(resource, ['getAll']),
			description: 'Whether to return all results or only up to a given limit',
		},
		{
			displayName: 'Limit',
			name: 'limit',
			type: 'number',
			typeOptions: { minValue: 1 },
			default: 50,
			displayOptions: { show: { resource: [resource], operation: ['getAll'], returnAll: [false] } },
			description: 'Max number of results to return',
		},
	];
}
