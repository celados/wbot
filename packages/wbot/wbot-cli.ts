#!/usr/bin/env bun

import { createCli, defineBase, defineRouter, group } from '@celados/argc'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import * as v from 'valibot'

import type { WbotClient } from './platform-client'

import packageJson from './package.json' with { type: 'json' }
import { MAX_SEND_IMAGE_BYTES } from './platform-client'
import {
	createWbotPlatformClientFromEnvironment,
	storeWbotApiKey,
} from './wbot-config'
import { runWbotMcpServer } from './wbot-mcp'

const base = defineBase({ jsonSchema: toStandardJsonSchema })
const nonEmptyString = v.pipe(v.string(), v.minLength(1))
const envVarName = v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/))
const limit = v.optional(
	v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
	50,
)
const messagePageInput = v.strictObject({
	conversationId: nonEmptyString,
	cursor: v.optional(nonEmptyString),
	limit,
})
const messageGetInput = v.strictObject({
	conversationId: nonEmptyString,
	messageId: nonEmptyString,
})
const messageSendInput = v.strictObject({
	conversationId: nonEmptyString,
	requestId: nonEmptyString,
	text: v.optional(nonEmptyString),
	imagePath: v.optional(nonEmptyString),
	requestedBy: nonEmptyString,
})
const outboundSendGetInput = v.strictObject({
	outboundSendId: nonEmptyString,
})

const webhookConversationIdsInput = v.nullable(
	v.pipe(v.array(nonEmptyString), v.minLength(1), v.maxLength(100)),
)
const webhookIdInput = v.strictObject({ webhookId: nonEmptyString })
const webhookCreateInput = v.strictObject({
	url: v.pipe(nonEmptyString, v.maxLength(2048)),
	conversationIds: v.optional(webhookConversationIdsInput),
	signingSecretEnv: v.optional(envVarName, 'WBOT_WEBHOOK_SIGNING_SECRET'),
})
const webhookUpdateInput = v.strictObject({
	webhookId: nonEmptyString,
	url: v.optional(v.pipe(nonEmptyString, v.maxLength(2048))),
	conversationIds: v.optional(webhookConversationIdsInput),
	status: v.optional(v.picklist(['active', 'disabled'])),
	rotateSecret: v.optional(v.boolean()),
	signingSecretEnv: v.optional(envVarName),
})
const webhookRetryInput = v.strictObject({
	webhookId: nonEmptyString,
	conversationId: v.optional(nonEmptyString),
})

const callPlatform = async <Result>(
	operation: (client: WbotClient) => Promise<Result>,
) => {
	const client = await createWbotPlatformClientFromEnvironment(process.env)
	return JSON.stringify(await operation(client))
}

const assertValidWebhookUrl = (rawUrl: string): void => {
	let url: URL
	try {
		url = new URL(rawUrl)
	} catch {
		throw new Error('Webhook URL must be valid HTTPS')
	}
	if (
		url.protocol !== 'https:' ||
		url.username ||
		url.password ||
		url.hash ||
		(url.port && url.port !== '443')
	) {
		throw new Error(
			'Webhook URL must use HTTPS port 443 without credentials or fragments',
		)
	}
}

const readWebhookSigningSecret = (envName: string): string => {
	const signingSecret = process.env[envName]
	if (!signingSecret || !/^[A-Za-z0-9_-]{43,128}$/.test(signingSecret)) {
		throw new Error(
			'Webhook signing secret environment variable must contain 43–128 base64url characters.',
		)
	}
	return signingSecret
}

const router = defineRouter({
	webhooks: group(
		{ description: 'Manage Platform v2 HTTPS doorbell webhook endpoints' },
		{
			create: base.command(
				{
					description:
						'Create a webhook endpoint (omit conversationIds for all read-granted conversations); read signing secret from an environment variable',
					input: webhookCreateInput,
				},
				(args) => {
					const { signingSecretEnv, url, conversationIds } = args.input
					assertValidWebhookUrl(url)
					const signingSecret = readWebhookSigningSecret(signingSecretEnv)
					return callPlatform((client) =>
						client.createWebhook({
							url,
							signingSecret,
							...(conversationIds === undefined ? {} : { conversationIds }),
						}),
					)
				},
			),
			list: base.command(
				{
					description:
						'List webhook endpoints and derived delivery health summaries',
				},
				() => callPlatform((client) => client.listWebhooks()),
			),
			get: base.command(
				{
					description:
						'Get one webhook endpoint with per-conversation delivery states',
					input: webhookIdInput,
				},
				(args) => callPlatform((client) => client.getWebhook(args.input)),
			),
			update: base.command(
				{
					description:
						'Update URL, conversationIds, status, or rotate the signing secret from an environment variable',
					input: webhookUpdateInput,
				},
				(args) => {
					const {
						webhookId,
						url,
						conversationIds,
						status,
						rotateSecret,
						signingSecretEnv,
					} = args.input
					if (url !== undefined) assertValidWebhookUrl(url)
					if (rotateSecret === false && signingSecretEnv !== undefined) {
						throw new Error(
							'rotateSecret: false cannot be combined with signingSecretEnv',
						)
					}
					const shouldRotate =
						rotateSecret === true || signingSecretEnv !== undefined
					const signingSecret = shouldRotate
						? readWebhookSigningSecret(
								signingSecretEnv ?? 'WBOT_WEBHOOK_SIGNING_SECRET',
							)
						: undefined
					if (
						url === undefined &&
						conversationIds === undefined &&
						status === undefined &&
						signingSecret === undefined
					) {
						throw new Error(
							'Specify at least one field to update (url, conversationIds, status, rotateSecret, or signingSecretEnv)',
						)
					}
					return callPlatform((client) =>
						client.updateWebhook({
							webhookId,
							...(url === undefined ? {} : { url }),
							...(conversationIds === undefined ? {} : { conversationIds }),
							...(status === undefined ? {} : { status }),
							...(signingSecret === undefined ? {} : { signingSecret }),
						}),
					)
				},
			),
			retry: base.command(
				{
					description:
						'Retry failed or cancelled deliveries on a webhook endpoint; does not consume messages',
					input: webhookRetryInput,
				},
				(args) => callPlatform((client) => client.retryWebhook(args.input)),
			),
			delete: base.command(
				{ description: 'Delete a webhook endpoint', input: webhookIdInput },
				(args) => callPlatform((client) => client.deleteWebhook(args.input)),
			),
		},
	),
	auth: group(
		{
			description: 'Configure local wbot credentials',
			visibility: 'hidden',
		},
		{
			set: base.command(
				{ description: 'Read and save an API key without echoing it' },
				async () => {
					const apiKey = await readHiddenApiKey()
					const path = await storeWbotApiKey(process.env, apiKey)
					return JSON.stringify({ configured: true, path })
				},
			),
		},
	),
	accounts: group(
		{ description: 'Read the accounts behind readable conversations' },
		{
			list: base.command(
				{
					description:
						'List accounts with capabilities and capture freshness (quiet is not the same as current)',
				},
				() => callPlatform((client) => client.listAccounts()),
			),
		},
	),
	conversations: group(
		{ description: 'Read wbot conversations' },
		{
			list: base.command(
				{
					description:
						'List every conversation this API key can read, most recent activity first (not paginated)',
				},
				() => callPlatform((client) => client.listConversations()),
			),
		},
	),
	messages: group(
		{ description: 'Read and send wbot messages' },
		{
			history: base.command(
				{
					description:
						'Read newest messages (oldest first within a page) and page backward with nextCursor',
					input: messagePageInput,
				},
				(args) => callPlatform((client) => client.listMessages(args.input)),
			),
			updates: base.command(
				{
					description:
						'Read message changes forward from a saved cursor; without cursor, return no items and a tail cursor to save',
					input: messagePageInput,
				},
				(args) => callPlatform((client) => client.listChanges(args.input)),
			),
			get: base.command(
				{
					description:
						'Get the latest projection of one message with a freshly signed attachment URL',
					input: messageGetInput,
				},
				(args) => callPlatform((client) => client.getMessage(args.input)),
			),
			send: base.command(
				{
					description:
						'Queue text or one JPEG using exactly one of text/imagePath and a caller-owned requestId; not a delivery receipt',
					input: messageSendInput,
				},
				async (args) => {
					const { text, imagePath, ...identity } = args.input
					if (text !== undefined && imagePath === undefined) {
						return callPlatform((client) =>
							client.sendText({ ...identity, text }),
						)
					}
					if (imagePath === undefined || text !== undefined) {
						throw new Error('Specify exactly one of text or imagePath')
					}
					const base64 = await readImageFile(imagePath)
					return callPlatform((client) =>
						client.sendImage({
							...identity,
							content: { kind: 'image', base64 },
						}),
					)
				},
			),
		},
	),
	'outbound-sends': group(
		{ description: 'Inspect send outcomes' },
		{
			get: base.command(
				{
					description:
						'Get a send outcome; accepted is not delivered, and indeterminate must not be automatically resent',
					input: outboundSendGetInput,
				},
				(args) => callPlatform((client) => client.getOutboundSend(args.input)),
			),
		},
	),
	mcp: base.command(
		{ description: 'Start the read-only wbot MCP server over stdio' },
		runWbotMcpServer,
	),
})

const app = createCli(router, {
	name: 'wbot',
	version: packageJson.version,
	description:
		'Read WeChat conversations and send authorized text or JPEG images through wbot',
})

if (import.meta.main) process.exitCode = await app.run()

async function readHiddenApiKey() {
	const input = process.stdin
	if (!input.isTTY || typeof input.setRawMode !== 'function') {
		throw new Error(
			'`wbot auth set` requires an interactive terminal. Set WBOT_API_KEY for automation.',
		)
	}
	input.setEncoding('utf8')
	input.setRawMode(true)
	input.resume()
	process.stderr.write('API key: ')
	try {
		return await new Promise<string>((resolve, reject) => {
			let secret = ''
			const onData = (chunk: string) => {
				for (const character of chunk) {
					if (character === '\u0003') {
						cleanup()
						reject(new Error('wbot credential setup cancelled.'))
						return
					}
					if (character === '\r' || character === '\n') {
						cleanup()
						if (secret.length === 0) {
							reject(new Error('wbot API key must be non-empty.'))
						} else {
							resolve(secret)
						}
						return
					}
					if (character === '\u007f' || character === '\b') {
						secret = secret.slice(0, -1)
					} else {
						secret += character
					}
				}
			}
			const cleanup = () => {
				input.off('data', onData)
			}
			input.on('data', onData)
		})
	} finally {
		input.setRawMode(false)
		input.pause()
		process.stderr.write('\n')
	}
}

async function readImageFile(path: string): Promise<string> {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
	try {
		const info = await file.stat()
		if (!info.isFile() || info.size < 1 || info.size > MAX_SEND_IMAGE_BYTES) {
			throw new Error('Expected a regular JPEG file within 5 MiB')
		}
		const bytes = Buffer.alloc(MAX_SEND_IMAGE_BYTES + 1)
		let size = 0
		while (size < bytes.length) {
			const { bytesRead } = await file.read(
				bytes,
				size,
				bytes.length - size,
				size,
			)
			if (!bytesRead) break
			size += bytesRead
		}
		if (size > MAX_SEND_IMAGE_BYTES) throw new Error('Image exceeds 5 MiB')
		return bytes.subarray(0, size).toString('base64')
	} finally {
		await file.close()
	}
}
