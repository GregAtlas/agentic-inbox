// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org

export interface Env extends Cloudflare.Env {
	POLICY_AUD: string;
	TEAM_DOMAIN: string;
	B2_ENDPOINT?: string;
	B2_BUCKET_NAME?: string;
	B2_KEY_ID: string;
	B2_APP_KEY: string;
	BREVO_API_KEY: string;
}
