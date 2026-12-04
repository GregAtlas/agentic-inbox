// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org

import { routeAgentRequest } from "agents";
import { Hono } from "hono";
import { jwtVerify, createRemoteJWKSet } from "jose";
import { createRequestHandler } from "react-router";
import { app as apiApp, receiveEmail } from "./index";
import { EmailMCP } from "./mcp";
import { createB2BucketAdapter, createBrevoEmailAdapter } from "./b2-adapter";
import type { Env } from "./types";

export { MailboxDO } from "./durableObject";
export { EmailAgent } from "./agent";
export { EmailMCP } from "./mcp";

declare module "react-router" {
	export interface AppLoadContext {
		cloudflare: {
			env: Env;
			ctx: ExecutionContext;
		};
	}
}

function withExternalStorageAndEmail(env: Env): Env {
	return {
		...env,
		BUCKET: createB2BucketAdapter(env),
		EMAIL: createBrevoEmailAdapter(env),
	};
}

const requestHandler = createRequestHandler(
	() => import("virtual:react-router/server-build"),
	import.meta.env.MODE,
);

function getAccessUrls(teamDomain: string) {
	const certsPath = "/cdn-cgi/access/certs";
	const teamUrl = new URL(teamDomain);
	const issuer = teamUrl.origin;
	const certsUrl = teamUrl.pathname.endsWith(certsPath)
		? teamUrl
		: new URL(certsPath, issuer);

	return { issuer, certsUrl };
}

// Main app that wraps the API and adds React Router fallback
const app = new Hono<{ Bindings: Env }>();

// Подменяем R2 на Backblaze B2 и Email Service на Brevo для всех запросов
app.use("*", async (c, next) => {
	c.env.BUCKET = createB2BucketAdapter(c.env);
	c.env.EMAIL = createBrevoEmailAdapter(c.env);
	return next();
});

// Cloudflare Access JWT validation middleware (production only)
app.use("*", async (c, next) => {
	if (import.meta.env.DEV) {
		return next();
	}

	const { POLICY_AUD, TEAM_DOMAIN } = c.env;

	if (!POLICY_AUD || !TEAM_DOMAIN) {
		return c.text(
			"Cloudflare Access must be configured in production. Set POLICY_AUD and TEAM_DOMAIN.",
			500,
		);
	}

	const token = c.req.header("cf-access-jwt-assertion");
	if (!token) {
		return c.text("Missing required CF Access JWT", 403);
	}

	try {
		const { issuer, certsUrl } = getAccessUrls(TEAM_DOMAIN);
		const JWKS = createRemoteJWKSet(certsUrl);
		await jwtVerify(token, JWKS, {
			issuer,
			audience: POLICY_AUD,
		});
	} catch {
		return c.text("Invalid or expired Access token", 403);
	}

	return next();
});

// MCP server endpoint
const mcpHandler = EmailMCP.serve("/mcp", { binding: "EMAIL_MCP" });
app.all("/mcp", async (c) => {
	return mcpHandler.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
});
app.all("/mcp/*", async (c) => {
	return mcpHandler.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
});

// Mount the API routes
app.route("/", apiApp);

// Agent WebSocket routing (pinned to US Western North America)
app.all("/agents/*", async (c) => {
	const url = new URL(c.req.url);
	const parts = url.pathname.split("/");
	if (parts.length >= 4 && parts[2] === "email-agent" && parts[3] && !parts[3].endsWith(":us")) {
		parts[3] = parts[3] + ":us";
		url.pathname = parts.join("/");
	}
	const usReq = new Request(url.toString(), c.req.raw);
	const response = await routeAgentRequest(usReq, c.env, { locationHint: "wnam" } as any);
	if (response) return response;
	return c.text("Agent not found", 404);
});

// React Router catch-all
app.all("*", (c) => {
	return requestHandler(c.req.raw, {
		cloudflare: { env: c.env, ctx: c.executionCtx as ExecutionContext },
	});
});

// Export the Hono app as the default export with an email handler
export default {
	fetch: app.fetch,
	async email(
		event: { raw: ReadableStream; rawSize: number },
		rawEnv: Env,
		ctx: ExecutionContext,
	) {
		const env = withExternalStorageAndEmail(rawEnv);
		try {
			await receiveEmail(event, env, ctx);
		} catch (e) {
			console.error("Failed to process incoming email:", (e as Error).message, (e as Error).stack);
			throw e;
		}
	},
};
