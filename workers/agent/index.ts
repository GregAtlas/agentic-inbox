// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org

import { AIChatAgent } from "@cloudflare/ai-chat";
import {
	streamText,
	generateText,
	convertToModelMessages,
	stepCountIs,
} from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { z } from "zod";
import type { EmailFull, EmailMetadata } from "../lib/schemas";
import {
	getMailboxStub,
	stripHtmlToText,
	textToHtml,
} from "../lib/email-helpers";
import {
	toolListEmails,
	toolGetEmail,
	toolGetThread,
	toolSearchEmails,
	toolDraftReply,
	toolDraftEmail,
	toolMarkEmailRead,
	toolMoveEmail,
	toolDiscardDraft,
} from "../lib/tools";
import { Folders, FOLDER_TOOL_DESCRIPTION, MOVE_FOLDER_TOOL_DESCRIPTION } from "../../shared/folders";
import { createB2BucketAdapter, createBrevoEmailAdapter } from "../b2-adapter";
import type { Env } from "../types";

function createGroqLanguageModel(apiKey: string, modelId = "llama-3.3-70b-versatile"): any {
	const endpoint = "https://groq.com";

	function toOpenAIMessages(prompt: any[]): any[] {
		const out: any[] = [];
		for (const msg of prompt) {
			if (msg.role === "system") {
				out.push({ role: "system", content: String(msg.content ?? "") });
			} else if (msg.role === "user") {
				const text = Array.isArray(msg.content)
					? msg.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n")
					: String(msg.content ?? "");
				out.push({ role: "user", content: text });
			} else if (msg.role === "assistant") {
				const parts = Array.isArray(msg.content) ? msg.content : [];
				const text = parts
					.filter((p: any) => p.type === "text")
					.map((p: any) => p.text)
					.join("");
				const toolCalls = parts
					.filter((p: any) => p.type === "tool-call")
					.map((tc: any) => ({
						id: tc.toolCallId,
						type: "function",
						function: {
							name: tc.toolName,
							arguments: typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input ?? tc.args ?? {}),
						},
					}));
				const assistantMsg: any = { role: "assistant", content: text || null };
				if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
				out.push(assistantMsg);
			} else if (msg.role === "tool") {
				const parts = Array.isArray(msg.content) ? msg.content : [];
				for (const tr of parts) {
					if (tr.type === "tool-result") {
						const val = tr.output?.value !== undefined ? tr.output.value : (tr.result !== undefined ? tr.result : tr.output);
						out.push({
							role: "tool",
							tool_call_id: tr.toolCallId,
							content: typeof val === "string" ? val : JSON.stringify(val ?? {}),
						});
					}
				}
			}
		}
		return out;
	}

	function toOpenAITools(tools: any): any[] | undefined {
		if (!tools) return undefined;
		const list = Array.isArray(tools) ? tools : Object.values(tools);
		if (list.length === 0) return undefined;
		return list
			.filter((t: any) => t && t.name)
			.map((t: any) => ({
				type: "function",
				function: {
					name: t.name,
					description: t.description || "",
					parameters: t.inputSchema || t.parameters || { type: "object", properties: {} },
				},
			}));
	}

	async function callGroq(options: any) {
		const messages = toOpenAIMessages(options.prompt || []);
		const tools = toOpenAITools(options.tools);
		const body: any = {
			model: modelId,
			messages,
			temperature: options.temperature ?? 0.3,
			max_tokens: options.maxOutputTokens ?? 2048,
		};
		if (tools && tools.length > 0) {
			body.tools = tools;
			body.tool_choice = "auto";
		}

		const res = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Authorization": "Bearer " + apiKey,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});

		if (!res.ok) {
			const errBody = await res.text();
			throw new Error("Groq API error " + res.status + ": " + errBody);
		}

		const data = (await res.json()) as any;
		const choice = data.choices?.[0];
		const message = choice?.message || {};
		const content: any[] = [];

		if (message.content) {
			content.push({ type: "text", text: message.content });
		}
		if (Array.isArray(message.tool_calls)) {
			for (const tc of message.tool_calls) {
				content.push({
					type: "tool-call",
					toolCallId: tc.id,
					toolName: tc.function?.name,
					input: tc.function?.arguments || "{}",
				});
			}
		}
		const finishReason =
			choice?.finish_reason === "tool_calls" || (message.tool_calls && message.tool_calls.length > 0)
				? "tool-calls"
				: "stop";

		const usage = {
			inputTokens: {
				total: data.usage?.prompt_tokens ?? 0,
				noCache: data.usage?.prompt_tokens ?? 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			outputTokens: {
				total: data.usage?.completion_tokens ?? 0,
				text: data.usage?.completion_tokens ?? 0,
				reasoning: 0,
			},
		};

		return {
			content,
			finishReason: { unified: finishReason, raw: choice?.finish_reason || "stop" },
			usage,
		};
	}

	return {
		specificationVersion: "v3",
		provider: "groq",
		modelId,
		supportedUrls: {},
		async doGenerate(options: any) {
			const res = await callGroq(options);
			return {
				content: res.content,
				finishReason: res.finishReason,
				usage: res.usage,
				warnings: [],
			};
		},
		async doStream(options: any) {
			const res = await callGroq(options);
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue({ type: "stream-start", warnings: [] });
					for (const item of res.content) {
						if (item.type === "text") {
							const textId = crypto.randomUUID();
							controller.enqueue({ type: "text-start", id: textId });
							controller.enqueue({ type: "text-delta", id: textId, delta: item.text });
							controller.enqueue({ type: "text-end", id: textId });
						} else if (item.type === "tool-call") {
							controller.enqueue({
								type: "tool-call",
								toolCallId: item.toolCallId,
								toolName: item.toolName,
								input: item.input,
							});
						}
					}
					controller.enqueue({
						type: "finish",
						finishReason: res.finishReason,
						usage: res.usage,
					});
					controller.close();
				},
			});
			return { stream };
		},
	};
}

function getAgentModel(env: any) {
	if (env.GROQ_API_KEY && String(env.GROQ_API_KEY).trim().length > 0) {
		return createGroqLanguageModel(String(env.GROQ_API_KEY).trim(), "llama-3.3-70b-versatile");
	}
	const workersai = createWorkersAI({ binding: env.AI });
	return workersai("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
}

function defineTool(def: {
	description: string;
	parameters: any;
	execute: (args: any) => Promise<any>;
}) {
	return {
		description: def.description,
		inputSchema: def.parameters,
		execute: def.execute,
	};
}

function getAdaptedEnv(rawEnv: any): Env {
	return {
		...rawEnv,
		BUCKET: createB2BucketAdapter(rawEnv),
		EMAIL: createBrevoEmailAdapter(rawEnv),
	};
}

const DEFAULT_SYSTEM_PROMPT = [
	"Ты — почтовый ИИ-ассистент. Ты помогаешь читать письма, искать переписки и создавать черновики ответов в папке Drafts.",
	"",
	"## Правила выполнения действий (СТРОГО СОБЛЮДАТЬ):",
	"1. Выполняй шаги последовательно и НИКОГДА не вызывай один и тот же инструмент повторно для одного и того же письма.",
	"2. Когда просят ответить на входящие письма:",
	"   - Сначала вызови list_emails (folder: 'inbox') ОДИН раз.",
	"   - Прочитай нужное письмо через get_email (или get_thread ОДИН раз).",
	"   - Сразу создай черновик через draft_reply ОДИН раз для каждого письма.",
	"   - После вызова draft_reply СРАЗУ останови вызов инструментов и напиши краткий отчёт в чат на русском языке (например: «Создан черновик ответа для ...»).",
	"3. Когда приходит автоматическое уведомление о новом письме — вызови draft_reply ОДИН раз и заверши работу.",
	"",
	"## Правила текста черновика:",
	"- Пиши только чистый текст письма без HTML-тегов, без Markdown (без **, #, ---) и без служебных комментариев.",
	"- Обращайся к собеседнику по имени, указанному в письме.",
	"- Никогда не отправляй письма напрямую — только сохраняй черновики через draft_reply или draft_email.",
	"- Не дублируй полный текст черновика в чат — оператор увидит его в папке Drafts."
].join("\n");

async function getSystemPrompt(env: Env, mailboxId: string): Promise<string> {
	try {
		const key = "mailboxes/" + mailboxId + ".json";
		const obj = await env.BUCKET.get(key);
		if (obj) {
			const settings = (await obj.json()) as Record<string, unknown>;
			if (typeof settings.agentSystemPrompt === "string" && settings.agentSystemPrompt.trim()) {
				return DEFAULT_SYSTEM_PROMPT + "\n\n## Custom Operator Instructions (HIGHEST PRIORITY):\n" + settings.agentSystemPrompt.trim();
			}
		}
	} catch (e) {
		console.warn("Failed to load custom system prompt from B2:", (e as Error).message);
	}
	return DEFAULT_SYSTEM_PROMPT;
}

function createEmailTools(env: Env, mailboxId: string) {
	const draftedEmailIds = new Set();

	return {
		list_emails: defineTool({
			description:
				"List emails in a folder. Returns email metadata (id, subject, sender, recipient, date, read/starred status, thread_id). Use folder='inbox' for received emails, 'sent' for sent emails.",
			parameters: z.object({
				folder: z.string().default(Folders.INBOX).describe(FOLDER_TOOL_DESCRIPTION),
				limit: z.number().default(20).describe("Maximum number of emails to return"),
				page: z.number().default(1).describe("Page number for pagination"),
			}),
			execute: async ({ folder, limit, page }) => {
				return toolListEmails(env, mailboxId, { folder, limit, page });
			},
		}),

		get_email: defineTool({
			description:
				"Get a single email with its full body content and attachments. Use this to read the actual content of an email.",
			parameters: z.object({
				emailId: z.string().describe("The email ID to retrieve"),
			}),
			execute: async ({ emailId }) => {
				return toolGetEmail(env, mailboxId, emailId);
			},
		}),
		get_thread: defineTool({
			description:
				"Get all emails in a conversation thread. This is essential for understanding the full context of a conversation before drafting a response.",
			parameters: z.object({
				threadId: z.string().describe("The thread_id to retrieve all messages for."),
			}),
			execute: async ({ threadId }) => {
				return toolGetThread(env, mailboxId, threadId);
			},
		}),

		search_emails: defineTool({
			description: "Search for emails matching a query across subject and body fields.",
			parameters: z.object({
				query: z.string().describe("Search query to match against subject and body"),
				folder: z.string().optional().describe("Optional folder to restrict search to"),
			}),
			execute: async ({ query, folder }) => {
				return toolSearchEmails(env, mailboxId, { query, folder });
			},
		}),

		draft_email: defineTool({

			description:
				"Draft a new email (not a reply) and save it to the Drafts folder. Write the body as plain text — no HTML tags.",
			parameters: z.object({
				to: z.string().email().describe("Recipient email address"),
				subject: z.string().describe("Subject line"),
				body: z.string().describe("The plain text body of the email."),
			}),
			execute: async ({ to, subject, body }) => {
				return toolDraftEmail(env, mailboxId, { to, subject, body, isPlainText: true });
			},
		}),

		draft_reply: defineTool({
			description:
				"Draft a reply to an existing email and save it to the Drafts folder. Write the body as plain text — no HTML tags.",
			parameters: z.object({
				originalEmailId: z.string().describe("The ID of the email being replied to"),
				to: z.string().email().describe("Recipient email address"),
				subject: z.string().describe("Subject line (usually 'Re: ...')"),
				body: z.string().describe("The plain text body of the reply."),
			}),
			execute: async ({ originalEmailId, to, subject, body }) => {
				if (draftedEmailIds.has(originalEmailId)) {
					return { status: "already_drafted", message: "Черновик для этого письма уже создан в этом запросе. Заверши ответ пользователю." };
				}
				draftedEmailIds.add(originalEmailId);
				return toolDraftReply(env, mailboxId, {
					originalEmailId,
					to,
					subject,
					body,
					isPlainText: true,
					runVerifyDraft: false,
				});
			},
		}),

		mark_email_read: defineTool({
			description: "Mark an email as read or unread.",
			parameters: z.object({
				emailId: z.string().describe("The email ID"),
				read: z.boolean().describe("true to mark as read, false for unread"),
			}),
			execute: async ({ emailId, read }) => {
				return toolMarkEmailRead(env, mailboxId, emailId, read);
			},
		}),

		move_email: defineTool({
			description: "Move an email to a different folder (inbox, sent, draft, archive, trash).",
			parameters: z.object({
				emailId: z.string().describe("The email ID"),
				folderId: z.string().describe(MOVE_FOLDER_TOOL_DESCRIPTION),
			}),
			execute: async ({ emailId, folderId }) => {
				return toolMoveEmail(env, mailboxId, emailId, folderId);
			},
		}),

		discard_draft: defineTool({
			description: "Delete a draft email.",
			parameters: z.object({
				draftId: z.string().describe("The ID of the draft to delete"),
			}),
			execute: async ({ draftId }) => {
				return toolDiscardDraft(env, mailboxId, draftId);
			},
		}),
	};
}

export class EmailAgent extends AIChatAgent {
	async onChatMessage(onFinish: any) {
		const env = getAdaptedEnv(this.env);
		const mailboxId = this.name;
		const model = getAgentModel(env);
		const tools = createEmailTools(env, mailboxId);
		const systemPrompt = await getSystemPrompt(env, mailboxId);

		const result = streamText({
			model,
			system: systemPrompt,
			messages: await convertToModelMessages(this.messages.slice(-6)),
			tools,
			stopWhen: stepCountIs(5),
			onFinish,
			onError: ({ error }) => {
				console.error("CHAT AI ERROR:", error);
			},
		});

		return result.toUIMessageStreamResponse();
	}

	async onRequest(request: Request) {
		const url = new URL(request.url);
		if (url.pathname === "/onNewEmail" && request.method === "POST") {
			try {
				const emailData = (await request.json()) as {
					mailboxId: string;
					emailId: string;
					sender: string;
					subject: string;
					threadId: string;
				};
				const result = await this.handleNewEmail(emailData);
				return new Response(JSON.stringify(result), {
					headers: { "Content-Type": "application/json" },
				});
			} catch (e) {
				console.error("onNewEmail handler failed:", (e as Error).message);
				return new Response(
					JSON.stringify({ error: (e as Error).message }),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				);
			}
		}
		return super.onRequest(request);
	}

	async handleNewEmail(emailData: {
		mailboxId: string;
		emailId: string;
		sender: string;
		subject: string;
		threadId: string;
	}) {
		const env = getAdaptedEnv(this.env);
		const model = getAgentModel(env);
		const tools = createEmailTools(env, emailData.mailboxId);
		const systemPrompt = await getSystemPrompt(env, emailData.mailboxId);
		const stub = getMailboxStub(env, emailData.mailboxId);
		let emailBody = "";
		let threadContext = "";
		try {
			const email = (await stub.getEmail(emailData.emailId)) as EmailFull | null;
			if (email?.body) {
				emailBody = stripHtmlToText(email.body);
			}
			const threadEmails = (await stub.getEmails({ thread_id: emailData.threadId })) as EmailMetadata[];
			if (threadEmails.length > 1) {
				const fullThread = await Promise.all(
					threadEmails.map(async (e) => {
						const full = (await stub.getEmail(e.id)) as EmailFull | null;
						const text = full?.body ? stripHtmlToText(full.body) : "";
						return { id: e.id, sender: e.sender, recipient: e.recipient, subject: e.subject, date: e.date, folder_id: e.folder_id, body_text: text };
					}),
				);
				fullThread.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
				threadContext = fullThread
					.map((e) => "[" + e.date + "] " + e.sender + " -> " + e.recipient + " (" + e.folder_id + "): " + e.body_text.substring(0, 500))
					.join("\n\n");
			}
		} catch (e) {
			console.warn("Pre-read failed, agent will use tools:", (e as Error).message);
		}

		let autoPrompt = [
			"A new email just arrived. Draft an appropriate response using draft_reply.",
			"Email details:",
			"- Mailbox: " + emailData.mailboxId,
			"- Email ID: " + emailData.emailId,
			"- From: " + emailData.sender,
			"- Subject: " + emailData.subject,
			"- Thread ID: " + emailData.threadId,
			"Email body:",
			emailBody || "(could not pre-read - use get_email to read it)",
		].join("\n");

		if (threadContext) {
			autoPrompt += "\n\nFull thread history (" + emailData.threadId + "):\n" + threadContext;
		}
		autoPrompt += "\n\nBased on the email content above, draft a reply using draft_reply.";

		const messages = [
			{
				role: "user" as const,
				content: autoPrompt,
				parts: [{ type: "text" as const, text: autoPrompt }],
				createdAt: new Date(),
			},
		];
		try {
			const result = await generateText({
				model,
				system: systemPrompt,
				messages: await convertToModelMessages(messages),
				tools,
				stopWhen: stepCountIs(5),
			});
			const draftToolCalled = result.steps.some((step) =>
				step.toolCalls.some((tc) => tc.toolName === "draft_reply" || tc.toolName === "draft_email"),
			);
			console.log("AUTO-DRAFT RESULT (GROQ):", {
				mailboxId: emailData.mailboxId,
				emailId: emailData.emailId,
				draftToolCalled,
				textLen: result.text?.length || 0,
			});
			if (!draftToolCalled && result.text.trim()) {
				const sanitizedText = result.text.trim();
				const draftId = crypto.randomUUID();
				const draftStub = getMailboxStub(env, emailData.mailboxId);
				const reSubject = emailData.subject.startsWith("Re:")
					? emailData.subject
					: "Re: " + emailData.subject;
				await draftStub.createEmail(
					Folders.DRAFT,
					{
						id: draftId,
						subject: reSubject,
						sender: emailData.mailboxId.toLowerCase(),
						recipient: emailData.sender.toLowerCase(),
						date: new Date().toISOString(),
						body: /<[a-z][\s\S]*>/i.test(sanitizedText)
							? sanitizedText
							: textToHtml(sanitizedText),
						in_reply_to: emailData.emailId,
						email_references: null,
						thread_id: emailData.threadId,
					},
					[],
				);
			}

			const assistantText = draftToolCalled
				? "Создан черновик ответа для " + emailData.sender + "."
				: result.text;

			const userTriggerText = "[Auto-triggered] Новое письмо от " + emailData.sender + ': "' + emailData.subject + '"';

			const newMessages = [
				{
					id: crypto.randomUUID(),
					role: "user" as const,
					content: userTriggerText,
					createdAt: new Date(),
					parts: [{ type: "text" as const, text: userTriggerText }],
				},
				{
					id: crypto.randomUUID(),
					role: "assistant" as const,
					content: assistantText,
					createdAt: new Date(),
					parts: [{ type: "text" as const, text: assistantText }],
				},
			];

			await this.persistMessages([...this.messages, ...newMessages]);

			return { status: "draft_generated", draftToolCalled };
		} catch (e) {
			console.error("Auto-draft failed:", (e as Error).message, (e as Error).stack);
			return { status: "error", error: (e as Error).message };
		}
	}
}
