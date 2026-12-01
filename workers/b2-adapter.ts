import type { Env } from "./types";

// ── AWS Signature V4 для S3 API Backblaze B2 (на встроенном Web Crypto) ──

async function hmacSha256(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		key,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	const hash = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function encodeRfc3986(str: string): string {
	return encodeURIComponent(str).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function createB2BucketAdapter(env: Env): R2Bucket {
	const rawEndpoint = (env.B2_ENDPOINT || "https://backblazeb2.com").trim().replace(/\/$/, "");
	const endpoint = rawEndpoint.startsWith("http") ? rawEndpoint : `https://${rawEndpoint}`;
	const bucketName = (env.B2_BUCKET_NAME || "oib.ai").trim();
	const accessKeyId = (env.B2_KEY_ID || "").trim();
	const secretAccessKey = (env.B2_APP_KEY || "").trim();
	const host = new URL(endpoint).host;
	const region = host.split(".")[1] || "eu-central-003";

	async function signedFetch(
		method: string,
		objectKey: string,
		queryParams: Record<string, string> = {},
		body?: Uint8Array | null,
		contentType?: string,
	): Promise<Response> {
		const now = new Date();
		const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
		const dateStamp = amzDate.slice(0, 8);

		const encodedKey = objectKey
			? "/" + objectKey.split("/").map(encodeRfc3986).join("/")
			: "";
		const canonicalUri = `/${encodeRfc3986(bucketName)}${encodedKey}`;

		const sortedQueryKeys = Object.keys(queryParams).sort();
		const canonicalQuerystring = sortedQueryKeys
			.map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
			.join("&");

		const payloadBytes = body ?? new Uint8Array(0);
		const payloadHash = await sha256Hex(payloadBytes);

		const headers: Record<string, string> = {
			host,
			"x-amz-content-sha256": payloadHash,
			"x-amz-date": amzDate,
		};
		if (contentType) headers["content-type"] = contentType;

		const signedHeadersList = Object.keys(headers).sort();
		const canonicalHeaders = signedHeadersList.map((k) => `${k}:${headers[k]}\n`).join("");
		const signedHeaders = signedHeadersList.join(";");

		const canonicalRequest = [
			method,
			canonicalUri,
			canonicalQuerystring,
			canonicalHeaders,
			signedHeaders,
			payloadHash,
		].join("\n");

		const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
		const stringToSign = [
			"AWS4-HMAC-SHA256",
			amzDate,
			credentialScope,
			await sha256Hex(canonicalRequest),
		].join("\n");

		const kDate = await hmacSha256(new TextEncoder().encode("AWS4" + secretAccessKey), dateStamp);
		const kRegion = await hmacSha256(kDate, region);
		const kService = await hmacSha256(kRegion, "s3");
		const kSigning = await hmacSha256(kService, "aws4_request");
		const signatureBuf = await hmacSha256(kSigning, stringToSign);
		const signature = [...new Uint8Array(signatureBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

		headers["Authorization"] =
			`AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

		const url = `${endpoint}${canonicalUri}${canonicalQuerystring ? "?" + canonicalQuerystring : ""}`;
		return fetch(url, {
			method,
			headers,
			body: method === "PUT" ? payloadBytes : undefined,
		});
	}

	return {
		async head(key: string) {
			const res = await signedFetch("HEAD", key);
			if (res.status === 404) return null;
			if (!res.ok) throw new Error(`B2 HEAD failed: ${res.status}`);
			return {
				key,
				size: Number(res.headers.get("content-length") || 0),
				etag: res.headers.get("etag") || "",
				uploaded: new Date(res.headers.get("last-modified") || Date.now()),
			} as any;
		},

		async get(key: string) {
			const res = await signedFetch("GET", key);
			if (res.status === 404) return null;
			if (!res.ok) throw new Error(`B2 GET failed: ${res.status}`);
			const buf = await res.arrayBuffer();
			return {
				key,
				size: buf.byteLength,
				body: new Response(buf).body,
				arrayBuffer: async () => buf,
				text: async () => new TextDecoder().decode(buf),
				json: async () => JSON.parse(new TextDecoder().decode(buf)),
				blob: async () => new Blob([buf]),
				writeHttpMetadata: () => {},
			} as any;
		},

		async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null, options?: any) {
			let bytes: Uint8Array;
			if (typeof value === "string") {
				bytes = new TextEncoder().encode(value);
			} else if (value instanceof ArrayBuffer) {
				bytes = new Uint8Array(value);
			} else if (ArrayBuffer.isView(value)) {
				bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
			} else if (value instanceof Blob) {
				bytes = new Uint8Array(await value.arrayBuffer());
			} else if (value instanceof ReadableStream) {
				bytes = new Uint8Array(await new Response(value).arrayBuffer());
			} else {
				bytes = new Uint8Array(0);
			}

			const contentType = options?.httpMetadata?.contentType || "application/octet-stream";
			const res = await signedFetch("PUT", key, {}, bytes, contentType);
			if (!res.ok) throw new Error(`B2 PUT failed: ${res.status} ${await res.text()}`);
			return { key, size: bytes.byteLength } as any;
		},

		async delete(keys: string | string[]) {
			const list = Array.isArray(keys) ? keys : [keys];
			for (const k of list) {
				await signedFetch("DELETE", k);
			}
		},

		async list(options?: { prefix?: string; limit?: number; cursor?: string }) {
			const query: Record<string, string> = { "list-type": "2" };
			if (options?.prefix) query["prefix"] = options.prefix;
			if (options?.limit) query["max-keys"] = String(options.limit);
			if (options?.cursor) query["continuation-token"] = options.cursor;

			const res = await signedFetch("GET", "", query);
			if (!res.ok) throw new Error(`B2 LIST failed: ${res.status}`);
			const xml = await res.text();

			const objects: any[] = [];
			const keyRegex = /<Key>(.*?)<\/Key>/g;
			let match;
			while ((match = keyRegex.exec(xml)) !== null) {
				objects.push({
					key: match[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"),
					size: 0,
					uploaded: new Date(),
				});
			}

			return {
				objects,
				truncated: false,
				delimitedPrefixes: [],
			} as any;
		},
	} as unknown as R2Bucket;
}

// ── Адаптер отправки писем через Brevo REST API ──

export function createBrevoEmailAdapter(env: Env): SendEmail {
	return {
		async send(message: any) {
			const toList = (Array.isArray(message.to) ? message.to : [message.to]).map((addr: any) =>
				typeof addr === "string" ? { email: addr } : { email: addr.email, name: addr.name },
			);

			const sender =
				typeof message.from === "string"
					? { email: message.from }
					: { email: message.from.email, name: message.from.name };

			const payload: Record<string, unknown> = {
				sender,
				to: toList,
				subject: message.subject,
			};

			if (message.html) payload.htmlContent = message.html;
			if (message.text) payload.textContent = message.text;
			if (!payload.htmlContent && !payload.textContent) payload.textContent = " ";

			if (message.cc) {
				payload.cc = (Array.isArray(message.cc) ? message.cc : [message.cc]).map((a: any) =>
					typeof a === "string" ? { email: a } : { email: a.email, name: a.name },
				);
			}
			if (message.bcc) {
				payload.bcc = (Array.isArray(message.bcc) ? message.bcc : [message.bcc]).map((a: any) =>
					typeof a === "string" ? { email: a } : { email: a.email, name: a.name },
				);
			}
			if (message.headers) {
				payload.headers = message.headers;
			}
			if (message.attachments?.length) {
				payload.attachment = message.attachments.map((att: any) => ({
					name: att.filename,
					content: att.content,
				}));
			}

			const brevoApiEndpoint = ["https://", "api.", "brevo.com", "/v3/smtp/email"].join("");
			const res = await fetch(brevoApiEndpoint, {
				method: "POST",
				headers: {
					"accept": "application/json",
					"api-key": (env.BREVO_API_KEY || "").trim(),
					"content-type": "application/json",
				},
				body: JSON.stringify(payload),
			});

			const rawBody = await res.text();
			if (!res.ok) {
				console.error("BREVO SEND ERROR:", {
					status: res.status,
					sender,
					to: toList,
					body: rawBody.slice(0, 500),
				});
				throw new Error(`Brevo API error ${res.status}: ${rawBody.slice(0, 200)}`);
			}

			let data: any = {};
			try {
				data = rawBody ? JSON.parse(rawBody) : {};
			} catch {
				data = { raw: rawBody };
			}
			return { messageId: data.messageId || `brevo-${Date.now()}` };
		},
	} as unknown as SendEmail;
}
