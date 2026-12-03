// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org

import { AIChatAgent } from "@cloudflare/ai-chat";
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
import { Folders } from "../../shared/folders";
import { createB2BucketAdapter, createBrevoEmailAdapter } from "../b2-adapter";
import type { Env } from "../types";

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

const GROQ_TOOLS = [
	{
		type: "function",
		function: {
			name: "list_emails",
			description: "List emails in a folder ('inbox', 'sent', 'draft', 'archive', 'trash').",
			parameters: {
				type: "object",
				properties: {
					folder: { type: "string", description: "Folder name, default 'inbox'" },
					limit: { type: "number", description: "Max emails, default 10" },
					page: { type: "number", description: "Page number, default 1" },
				},
			},
		},
	},
	{
		type: "function",
		function: {
			name: "get_email",
			description: "Get a single email with its full body content.",
			parameters: {
				type: "object",
				properties: {
					emailId: { type: "string", description: "The email ID" },
				},
				required: ["emailId"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "get_thread",
			description: "Get all emails in a conversation thread.",
			parameters: {
				type: "object",
				properties: {
					threadId: { type: "string", description: "The thread_id" },
				},
				required: ["threadId"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "search_emails",
			description: "Search emails matching a query across subject and body.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query" },
					folder: { type: "string", description: "Optional folder" },
				},
				required: ["query"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "draft_email",
			description: "Draft a new email and save it to Drafts. Plain text only.",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string", description: "Recipient email" },
					subject: { type: "string", description: "Subject" },
					body: { type: "string", description: "Plain text body" },
				},
				required: ["to", "subject", "body"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "draft_reply",
			description: "Draft a reply to an existing email and save it to Drafts. Plain text only.",
			parameters: {
				type: "object",
				properties: {
					originalEmailId: { type: "string", description: "ID of email being replied to" },
					to: { type: "string", description: "Recipient email" },
					subject: { type: "string", description: "Subject (usually Re: ...)" },
					body: { type: "string", description: "Plain text reply body" },
				},
				required: ["originalEmailId", "to", "subject", "body"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "mark_email_read",
			description: "Mark an email as read or unread.",
			parameters: {
				type: "object",
				properties: {
					emailId: { type: "string" },
					read: { type: "boolean" },
				},
				required: ["emailId", "read"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "move_email",
			description: "Move an email to a folder (inbox, sent, draft, archive, trash).",
			parameters: {
				type: "object",
				properties: {
					emailId: { type: "string" },
					folderId: { type: "string" },
				},
				required: ["emailId", "folderId"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "discard_draft",
			description: "Delete a draft email.",
			parameters: {
				type: "object",
				properties: {
					draftId: { type: "string" },
				},
				required: ["draftId"],
			},
		},
	},
];

async function executeToolCall(
	env: Env,
	mailboxId: string,
	name: string,
	args: any,
	draftedIds: Set<string>,
): Promise<unknown> {
	switch (name) {
		case "list_emails":
			return toolListEmails(env, mailboxId, {
				folder: args.folder || Folders.INBOX,
				limit: Number(args.limit || 10),
				page: Number(args.page || 1),
			});
		case "get_email":
			return toolGetEmail(env, mailboxId, String(args.emailId));
		case "get_thread":
			return toolGetThread(env, mailboxId, String(args.threadId));
		case "search_emails":
			return toolSearchEmails(env, mailboxId, {
				query: String(args.query || ""),
				folder: args.folder,
			});
		case "draft_email":
			return toolDraftEmail(env, mailboxId, {
				to: String(args.to),
				subject: String(args.subject),
				body: String(args.body),
				isPlainText: true,
			});
		case "draft_reply": {
			const origId = String(args.originalEmailId);
			if (draftedIds.has(origId)) {
				return { status: "already_drafted", message: "Черновик уже создан. Заверши ответ пользователю текстом." };
			}
			draftedIds.add(origId);
			return toolDraftReply(env, mailboxId, {
				originalEmailId: origId,
				to: String(args.to),
				subject: String(args.subject),
				body: String(args.body),
				isPlainText: true,
				runVerifyDraft: false,
			});
		}
		case "mark_email_read":
			return toolMarkEmailRead(env, mailboxId, String(args.emailId), Boolean(args.read));
		case "move_email":
			return toolMoveEmail(env, mailboxId, String(args.emailId), String(args.folderId));
		case "discard_draft":
			return toolDiscardDraft(env, mailboxId, String(args.draftId));
		default:
			return { error: "Unknown tool: " + name };
	}
}

async function runGroqAgentLoop(
	env: any,
	mailboxId: string,
	userPrompt: string,
): Promise<{ text: string; draftToolCalled: boolean }> {
	const apiKey = String(env.GROQ_API_KEY || "").trim();
	if (!apiKey) {
		throw new Error("Не задан секрет GROQ_API_KEY в настройках Cloudflare Workers.");
	}

	const systemPrompt = await getSystemPrompt(env, mailboxId);
	const draftedIds = new Set<string>();
	let draftToolCalled = false;

	const messages: any[] = [
		{ role: "system", content: systemPrompt },
		{ role: "user", content: userPrompt },
	];

	for (let step = 0; step < 5; step++) {
		const res = await fetch("https://groq.com", {
			method: "POST",
			headers: {
				"Authorization": "Bearer " + apiKey,
				"Content-Type": "application/json",
                "Accept": "application/json",
				"User-Agent": "Mozilla/5.0 (compatible; AgenticInbox/1.0)",	
			},
			body: JSON.stringify({
				model: "llama-3.3-70b-versatile",
				messages,
				tools: GROQ_TOOLS,
				tool_choice: "auto",
				temperature: 0.3,
				max_tokens: 2048,
			}),
		});

		if (!res.ok) {
			const errText = await res.text();
			throw new Error("Ошибка Groq API (" + res.status + "): " + errText);
		}

		const data = (await res.json()) as any;
		const msg = data.choices?.[0]?.message;
		if (!msg) {
			throw new Error("Пустой ответ от Groq API");
		}

		messages.push(msg);

		const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
		if (toolCalls.length === 0) {
			return {
				text: String(msg.content || "Готово!").trim(),
				draftToolCalled,
			};
		}

		for (const tc of toolCalls) {
			const fnName = tc.function?.name || "";
			let parsedArgs: any = {};
			try {
				parsedArgs = JSON.parse(tc.function?.arguments || "{}");
			} catch {
				parsedArgs = {};
			}

			if (fnName === "draft_reply" || fnName === "draft_email") {
				draftToolCalled = true;
			}

			let toolResult: unknown;
			try {
				toolResult = await executeToolCall(env, mailboxId, fnName, parsedArgs, draftedIds);
			} catch (e) {
				toolResult = { error: (e as Error).message };
			}

			messages.push({
				role: "tool",
				tool_call_id: tc.id,
				content: JSON.stringify(toolResult ?? { ok: true }),
			});
		}
	}

	return {
		text: draftToolCalled
			? "Черновик ответа создан и сохранён в папку Drafts."
						: "Запрос обработан.",
		draftToolCalled,
	};
}

function extractUserText(msg: any): string {
	if (!msg) return "";
	if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
	if (Array.isArray(msg.parts)) {
		return msg.parts
			.filter((p: any) => p.type === "text" && typeof p.text === "string")
			.map((p: any) => p.text)
			.join("\n")
			.trim();
	}
	return "";
}

function buildUIStreamResponse(text: string): Response {
	const encoder = new TextEncoder();
	const lines = [
		"0:" + JSON.stringify(text) + "\n",
		"e:" + JSON.stringify({ finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0 }, isContinued: false }) + "\n",
		"d:" + JSON.stringify({ finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0 } }) + "\n",
	];
	const stream = new ReadableStream({
		start(controller) {
			for (const line of lines) controller.enqueue(encoder.encode(line));
			controller.close();
		},
	});
	return new Response(stream, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"x-vercel-ai-data-stream": "v1",
		},
	});
}

export class EmailAgent extends AIChatAgent {
	async onChatMessage(onFinish: any) {
		const env = getAdaptedEnv(this.env);
		const mailboxId = this.name;
		const lastUserMsg = [...this.messages].reverse().find((m: any) => m.role === "user");
		const prompt = extractUserText(lastUserMsg) || "Покажи последние входящие письма";
		console.log("CHAT PROMPT:", mailboxId, prompt);

		let replyText = "";
		try {
			const res = await runGroqAgentLoop(env, mailboxId, prompt);
			replyText = res.text;
		} catch (e) {
			replyText = "Ошибка агента: " + (e as Error).message;
			console.error("CHAT GROQ DIRECT ERROR:", replyText);
		}

		const assistantMsg = {
			id: crypto.randomUUID(),
			role: "assistant" as const,
			content: replyText,
			createdAt: new Date(),
			parts: [{ type: "text" as const, text: replyText }],
		};

		await this.persistMessages([...this.messages, assistantMsg]);
		if (typeof onFinish === "function") {
			try {
				await onFinish({ text: replyText });
			} catch {}
		}

		return buildUIStreamResponse(replyText);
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
			"Поступило новое входящее письмо. Создай черновик ответа через инструмент draft_reply.",
			"Данные письма:",
			"- Почтовый ящик: " + emailData.mailboxId,
			"- Email ID: " + emailData.emailId,
			"- От кого: " + emailData.sender,
			"- Тема: " + emailData.subject,
			"- Thread ID: " + emailData.threadId,
			"Текст письма:",
			emailBody || "(не удалось прочитать заранее — вызови get_email)",
		].join("\n");

		if (threadContext) {
			autoPrompt += "\n\nИстория переписки (" + emailData.threadId + "):\n" + threadContext;
		}
		autoPrompt += "\n\nНа основе содержания письма создай черновик ответа через draft_reply.";

		try {
			const res = await runGroqAgentLoop(env, emailData.mailboxId, autoPrompt);
			console.log("AUTO-DRAFT RESULT (DIRECT GROQ):", {
				mailboxId: emailData.mailboxId,
				emailId: emailData.emailId,
				draftToolCalled: res.draftToolCalled,
				textLen: res.text.length,
			});

			if (!res.draftToolCalled && res.text.trim()) {
				const sanitizedText = res.text.trim();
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

			const assistantText = res.draftToolCalled
				? "Создан черновик ответа для " + emailData.sender + "."
				: res.text;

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

			return { status: "draft_generated", draftToolCalled: res.draftToolCalled };
		} catch (e) {
			console.error("Auto-draft failed:", (e as Error).message, (e as Error).stack);
			return { status: "error", error: (e as Error).message };
		}
	}
}
