# Шпаргалка по развёртыванию Agentic Inbox (Cloudflare Workers + Backblaze B2 + Brevo)

Архитектура позволяет запускать `agentic-inbox` на выделенном поддомене (например, `ml.tekhnocem.ru`), не конфликтуя с основным почтовым проектом (`openinbox`) на корневом домене (`tekhnocem.ru`), и заменяет платные R2 / Email Sending на Backblaze B2 и Brevo API.

---

## Шаг 1. Подготовка Backblaze B2 (Хранилище ящиков и вложений)
1. В консоли **Backblaze B2 → Buckets** создайте или выберите бакет (например, `oib.ai`).
2. Скопируйте **Endpoint** бакета (например, `://backblazeb2.com`).
3. В разделе **Application Keys** создайте ключ с правами `readFiles`, `writeFiles`, `listBuckets` (с доступом к нужному бакету) и сохраните `keyID` и `applicationKey`.

---

## Шаг 2. Конфигурация репозитория (`wrangler.jsonc` и адаптер)
1. В файле `wrangler.jsonc` убедитесь, что прописаны переменные `"vars"`, привязка `"ai"` и актуальный `"B2_ENDPOINT"` (обязательно с `https://` и региональным поддоменом `s3.<регион>`):
   ```jsonc
   "vars": {
     "B2_ENDPOINT": "https://://backblazeb2.com",
     "DOMAINS": "ml.tekhnocem.ru",
     "EMAIL_ADDRESSES": []
   },
   "ai": {
     "binding": "AI"
   }
   ```
2. В файле `workers/b2-adapter.ts` в функции `createBrevoEmailAdapter` запрос должен идти строго на API-шлюз Brevo (`https://brevo.com`):
   ```typescript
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
   ```
3. В `workers/app.ts` перед обработкой запросов подменяются биндинги `BUCKET` и `EMAIL`:
   ```typescript
   c.env.BUCKET = createB2BucketAdapter(c.env);
   c.env.EMAIL = createBrevoEmailAdapter(c.env);
   ```

---

## Шаг 3. Переменные и секреты в Cloudflare Workers
Откройте **Cloudflare Dashboard → Compute (Workers) → Workers & Pages → `agentic-inbox` → Settings → Variables and Secrets** и добавьте в блок **Runtime variables and secrets**:
* `B2_ENDPOINT` (Variable): `https://://backblazeb2.com`
* `B2_BUCKET_NAME` (Secret): имя бакета (например, `oib.ai`)
* `B2_KEY_ID` (Secret): ID ключа Backblaze B2
* `B2_APP_KEY` (Secret): секретный ключ Backblaze B2
* `BREVO_API_KEY` (Secret): API v3 ключ из Brevo (`xkeysib-...` из вкладки **SMTP & API → API Keys**)
* `DOMAINS` (Variable): `ml.tekhnocem.ru`
* `EMAIL_ADDRESSES` (JSON): `[]` (чтобы разрешить создание любых ящиков на поддомене)
* `POLICY_AUD` и `TEAM_DOMAIN` (Secret): параметры приложения Cloudflare Access.

*(Если при сборке появляется ошибка недействительного токена: **Settings → Builds → API token** → выбрать или перевыпустить токен для `agentic-inbox` → **Deployments → Retry build**).*

---

## Шаг 4. Настройка входящей почты (Cloudflare Email Routing)
Чтобы не затронуть `openinbox` на корневом домене `tekhnocem.ru`:
1. Откройте **Cloudflare → `tekhnocem.ru` → Email → Email Routing → Settings → Subdomains**.
2. Нажмите **Add subdomain** и добавьте `ml.tekhnocem.ru` (Cloudflare автоматически добавит 3 MX-записи только для этого поддомена).
3. Перейдите во вкладку **Routing rules** (глобальный `Catch-all → openinbox` не трогаем) и для каждого нового ящика создавайте правило:
   * **Custom address:** `имя-ящика` + `@ml.tekhnocem.ru`
   * **Action:** `Send to a Worker` → `agentic-inbox`
   *(Индивидуальные адреса всегда срабатывают приоритетнее, чем Catch-all).*

---

## Шаг 5. Настройка исходящей почты (Brevo + DNS)
1. В личном кабинете **Brevo → Senders, Domains & Dedicated IPs → Domains** добавьте поддомен `ml.tekhnocem.ru` (при запросе трекинг-субдомена укажите `track` или `send`).
2. В **Cloudflare → DNS → Records** добавьте записи строго с суффиксом `.ml` и выключенным проксированием (**DNS only / серое облачко**):
   * `TXT` | `ml` | `v=spf1 include:://brevo.com include:_spf.mx.cloudflare.net ~all`
   * `TXT` | `ml` | `brevo-code:<ваш-код-из-Brevo>`
   * `TXT` | `_dmarc.ml` | `v=DMARC1; p=none; rua=mailto:rua@://brevo.com` *(должна быть только одна запись DMARC!)*
   * `CNAME` | `brevo1._domainkey.ml` | `://brevo.com` (DNS only)
   * `CNAME` | `brevo2._domainkey.ml` | `://brevo.com` (DNS only)
   * `CNAME` | `send.ml` | `://brevosend.com` (DNS only)
   * `CNAME` | `r.send.ml` | `://brevosend.com` (DNS only)
   * `CNAME` | `img.send.ml` | `://brevosend.com` (DNS only)
3. В кабинете **Brevo** нажмите **Authenticate this email domain** и убедитесь, что все статусы стали зелёными.

---

## Шаг 6. Работа с ИИ-агентом и добавление новых ящиков
* **При создании нового ящика** в веб-интерфейсе (`Create New Mailbox`) файл настроек создаётся в B2 автоматически, а Brevo подписывает его автоматически. Нужно добавить **только одно правило** `новый-ящик@ml.tekhnocem.ru → Send to a Worker → agentic-inbox` в **Email Routing → Routing rules**.
* **Настройка ИИ:** в настройках ящика (шестерёнка) задаётся `Agent System Prompt` (роль и инструкции для ИИ), а в правой панели **AI Agent** внутри любого письма можно давать агенту команды на поиск, пересказ цепочки и генерацию черновиков ответа.
