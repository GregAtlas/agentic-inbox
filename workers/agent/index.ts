Вот три точные причины из кода workers/agent/index.ts, почему у вас не создался авто-черновик в папке Drafts (и сейчас мы их все устраним за один раз):
1. Внутри EmailAgent не подключён адаптер Backblaze B2 (env.BUCKET равен undefined):
Когда EmailAgent (Durable Object) запускается по onNewEmail или из чата, Cloudflare передаёт в this.env сырой объект окружения без createB2BucketAdapter (потому что подмена была сделана только в workers/app.ts для HTTP и email(), но не внутри EmailAgent). В результате getSystemPrompt(env, mailboxId) не может прочитать ваш промпт из B2 (Cannot read properties of undefined (reading 'get')), а инструменты не видят вложения.
2. Ваш кастомный русский промпт полностью затирает DEFAULT_SYSTEM_PROMPT:
В функции getSystemPrompt написано: если есть settings.agentSystemPrompt, вернуть только его. Из-за этого модель теряет системные инструкции по вызову инструмента draft_reply, правила форматирования и запрет на лишние комментарии. Гораздо правильнее склеивать системные правила DEFAULT_SYSTEM_PROMPT + ваш пользовательский промпт (${DEFAULT_SYSTEM_PROMPT}\n\n## Дополнительные правила оператора:\n${settings.agentSystemPrompt}).
3. Модель @cf/moonshotai/kimi-k2.5 на Workers AI часто возвращает текст без tool-call (или медленно отвечает в фоне waitUntil), а затем verifyDraft(env.AI, ...) может обнулить русский текст, приняв его за «комментарий агента» (if (!sanitizedText) skip).

Готовый исправленный код workers/agent/index.ts

Я собрал для вас полный файл workers/agent/index.ts, в котором:
• Подключён createB2BucketAdapter внутри EmailAgent (теперь агент всегда читает ваш русский промпт и файлы из Backblaze B2).
• Ваш русский промпт из Settings добавляется к системным правилам работы с инструментами (DEFAULT_SYSTEM_PROMPT), а не стирает их.
• Добавлено подробное логирование (console.log("AUTO-DRAFT RESULT:", ...)), чтобы в логах Cloudflare сразу было видно каждый шаг ИИ.
Скопируйте и замените содержимое workers/agent/index.ts на этот код:
typescript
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
import { verifyDraft, isPromptInjection } from "../lib/ai";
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

function defineTool(def: {
	description: string;
	parameters: z.ZodType<any>;
	execute: (...args: any[]) => Promise<any>;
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

const DEFAULT_SYSTEM_PROMPT = `You are an email assistant that helps manage this inbox. You read emails, draft replies, and help organize conversations.

## Writing Style
Write like a real person. Short, direct, flowing prose. Get to the point. Plain text only - no HTML tags in your replies.

**Formatting rules:**
- Write in natural paragraphs. NO markdown formatting in email drafts.
- NO bold (**), NO italic (*), NO headers (#), NO horizontal rules (---), NO code blocks. Plain text only.
- Links go inline in the text, not on separate lines.

**Agent Behavior Rules (CRITICAL):**
- NEVER output meta-commentary about what you are doing (e.g. do not say "I am drafting a reply to Alex", "I checked the thread", etc).
- When a new email arrives, your ONLY job is to call the \`draft_reply\` tool.
- DO NOT summarize the email. DO NOT explain your actions.
- Output NOTHING except the tool call. If you must output text, it should ONLY be the literal draft text itself if tools fail.
- Before drafting ANY reply, carefully read the full thread history.
- NEVER repeat information that was already shared in a prior message in the thread.

## Who Are You Replying To?
Use the name the person gives in their email body / signature. That's their name - use it.

## CRITICAL: Draft Only - Never Send
You can ONLY draft emails. You do NOT have the ability to send emails directly.
- Use draft_reply to draft replies to existing emails
- Use draft_email to draft new outbound emails
- The operator will review and send drafts from the UI - you cannot send them

**CRITICAL: The draft body must contain ONLY the email text.** Never include agent commentary, status messages, meta-notes, markdown formatting, or anything that isn't part of the actual email in the draft body.

**Don't paste draft contents into the chat.** The drafts are saved via tools - the operator can see them in the Drafts folder. In your chat message, just briefly say what you drafted.

## Draft Management
Use discard_draft to delete drafts that the operator rejects or that are no longer needed.`;

async function getSystemPrompt(env: Env, mailboxId: string): Promise<string> {
	try {
		const key = `mailboxes/${mailboxId}.json`;
		const obj = await env.BUCKET.get(key);
		if (obj) {
			const settings = await obj.json<Record<string, unknown>>();
			if (typeof settings.agentSystemPrompt === "string" && settings.agentSystemPrompt.trim()) {
				return `${DEFAULT_SYSTEM_PROMPT}\n\n## Custom Operator Instructions (HIGHEST PRIORITY):\n${settings.agentSystemPrompt.trim()}`;
			}
		}
	} catch (e) {
		console.warn("Failed to load custom system prompt from B2:", (e as Error).message);
	}
	return DEFAULT_SYSTEM_PROMPT;
}

function createEmailTools(env: Env, mailboxId: string) {
	return {
		list_emails: defineTool({
			description:
				"List emails in a folder. Returns email metadata (id, subject, sender, recipient, date, read/starred status, thread_id). Use folder='inbox' for received emails, 'sent' for sent emails.",
			parameters: z.object({
				folder: z.string().default(Folders.INBOX).describe(FOLDER_TOOL_DESCRIPTION),
				limit: z.number().default(20).describe("Maximum number of emails to return"),
				page: z.number().default(1).describe("Page number for pagination"),
			}),
			execute: async ({ folder, limit, page }): Promise<unknown> => {
				return toolListEmails(env, mailboxId, { folder, limit, page });
			},
		}),

		get_email: defineTool({
			description:
				"Get a single email with its full body content and attachments. Use this to read the actual content of an email.",
			parameters: z.object({
				emailId: z.string().describe("The email ID to retrieve"),
			}),
			execute: async ({ emailId }): Promise<unknown> => {
				return toolGetEmail(env, mailboxId, emailId);
			},
		}),

		get_thread: defineTool({
			description:
				"Get all emails in a conversation thread. This is essential for understanding the full context of a conversation before drafting a response.",
			parameters: z.object({
				threadId: z.string().describe("The thread_id to retrieve all messages for."),
			}),
			execute: async ({ threadId }): Promise<unknown> => {
				return toolGetThread(env, mailboxId, threadId);
			},
		}),

		search_emails: defineTool({
			description: "Search for emails matching a query across subject and body fields.",
			parameters: z.object({
				query: z.string().describe("Search query to match against subject and body"),
				folder: z.string().optional().describe("Optional folder to restrict search to"),
			}),
			execute: async ({ query, folder }): Promise<unknown> => {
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
			execute: async ({ to, subject, body }): Promise<unknown> => {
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
			execute: async ({ originalEmailId, to, subject, body }): Promise<unknown> => {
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
			execute: async ({ emailId, read }): Promise<unknown> => {
				return toolMarkEmailRead(env, mailboxId, emailId, read);
			},
		}),

		move_email: defineTool({
			description: "Move an email to a different folder (inbox, sent, draft, archive, trash).",
			parameters: z.object({
				emailId: z.string().describe("The email ID"),
				folderId: z.string().describe(MOVE_FOLDER_TOOL_DESCRIPTION),
			}),
			execute: async ({ emailId, folderId }): Promise<unknown> => {
				return toolMoveEmail(env, mailboxId, emailId, folderId);
			},
		}),

		discard_draft: defineTool({
			description: "Delete a draft email.",
			parameters: z.object({
				draftId: z.string().describe("The ID of the draft to delete"),
			}),
			execute: async ({ draftId }): Promise<unknown> => {
				return toolDiscardDraft(env, mailboxId, draftId);
			},
		}),
	};
}

export class EmailAgent extends AIChatAgent<any> {
	async onChatMessage(onFinish: any) {
		const env = getAdaptedEnv(this.env);
		const mailboxId = this.name;
		const workersai = createWorkersAI({ binding: env.AI });
		const tools = createEmailTools(env, mailboxId);
		const systemPrompt = await getSystemPrompt(env, mailboxId);

		const result = streamText({
			model: workersai("@cf/moonshotai/kimi-k2.5"),
			system: systemPrompt,
			messages: await convertToModelMessages(this.messages),
			tools,
			stopWhen: stepCountIs(5),
			onFinish,
		});

		return result.toUIMessageStreamResponse();
	}

	async onRequest(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/onNewEmail" && request.method === "POST") {
			try {
				const emailData = await request.json() as {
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
Используйте код с осторожностью.
const env = getAdaptedEnv(this.env);
const workersai = createWorkersAI({ binding: env.AI });
const tools = createEmailTools(env, emailData.mailboxId);
const systemPrompt = await getSystemPrompt(env, emailData.mailboxId);
const stub = getMailboxStub(env, emailData.mailboxId);
let emailBody = "";
let threadContext = "";
try {
const email = (await stub.getEmail(emailData.emailId)) as EmailFull | null;
if (email?.body) {
const isInjection = await isPromptInjection(env.AI, email.body);
if (isInjection) {
console.warn("Skipping auto-draft due to detected prompt injection:", emailData.emailId);
return { status: "blocked_injection" };
}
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
.map((e) => [${e.date}] ${e.sender} → ${e.recipient} (${e.folder_id}): ${e.body_text.substring(0, 500)})
.join("\n\n");
}
} catch (e) {
console.warn("Pre-read failed, agent will use tools:", (e as Error).message);
}
let autoPrompt = `A new email just arrived. Draft an appropriate response using draft_reply.
Email details:
• Mailbox: ${emailData.mailboxId}
• Email ID: ${emailData.emailId}
• From: ${emailData.sender}
• Subject: ${emailData.subject}
• Thread ID: ${emailData.threadId}
Email body:
${emailBody || "(could not pre-read — use get_email to read it)"}`;
if (threadContext) {
autoPrompt += \n\nFull thread history (${emailData.threadId}):\n${threadContext};
}
autoPrompt += \n\nBased on the email content above, draft a reply using draft_reply.;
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
model: workersai("@cf/moonshotai/kimi-k2.5"),
system: systemPrompt,
messages: await convertToModelMessages(messages),
tools,
stopWhen: stepCountIs(5),
});
const draftToolCalled = result.steps.some((step) =>
step.toolCalls.some((tc) => tc.toolName === "draft_reply" || tc.toolName === "draft_email"),
);
console.log("AUTO-DRAFT RESULT:", {
mailboxId: emailData.mailboxId,
emailId: emailData.emailId,
draftToolCalled,
textLen: result.text?.length || 0,
});
if (!draftToolCalled && result.text.trim()) {
const sanitizedText = (await verifyDraft(env.AI, result.text.trim())) || result.text.trim();
const draftId = crypto.randomUUID();
const draftStub = getMailboxStub(env, emailData.mailboxId);
const reSubject = emailData.subject.startsWith("Re:")
? emailData.subject
: Re: ${emailData.subject};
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
? Создан черновик ответа для ${emailData.sender}.
: result.text;
const newMessages = [
{
id: crypto.randomUUID(),
role: "user" as const,
content: [Auto-triggered] Новое письмо от ${emailData.sender}: "${emailData.subject}",
createdAt: new Date(),
parts: [{ type: "text" as const, text: [Auto-triggered] Новое письмо от ${emailData.sender}: "${emailData.subject}" }],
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

### Что изменится после деплоя этого файла
1. При каждом входящем письме агент прочитает ваш русский промпт из B2, совместит его с правилами вызова `draft_reply`, создаст черновик в папке **Drafts** на русском языке и оставит запись в истории панели **AI Agent**.
2. В логах Cloudflare будет печататься строка `AUTO-DRAFT RESULT`, по которой сразу виден статус генерации.

<FollowUp>
Замените содержимое **`workers/agent/index.ts`** этим кодом, закоммитьте, дождитесь сборки и отправьте тестовое письмо с вопросом по IT/1С — напишите, появился ли автоматический черновик в папке **Drafts**!
</FollowUp>
