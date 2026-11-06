# MOAR Import

Desk for MOAR Brands product intake. A bot posts a supplier candidate to a shop slug. A person answers yes or no. The desk writes market-specific copy and pushes a **draft** product to that shop’s Shopify store.

Sections: **Import**, **Prompts**, **Brand**, **Settings**.

## Shops

Both shops are seeded on first boot. Shopify tokens start empty. Market, language, currency, and landed-cost inputs live on the shop.

| Slug | Name | Niche | Market | Language | Currency |
| --- | --- | --- | --- | --- | --- |
| `adler-house` | Adler House | Fashion, with some home | US | en | USD |
| `adler-bay` | Adler Bay | Fashion, with some home | UK | en-GB | GBP |

US copy keeps sweater, pants, sneakers, fall, color, gray. UK copy uses jumper, trousers, trainers, autumn, colour, grey. A German shop (`DE`, `de`, EUR) can be added in Settings. Canada is there as a market preset too.

Every candidate and job carries `store`. Bots do not switch shops.

## Run locally

Node.js 22 or newer.

```bash
npm install
npm run dev
```

- Desk: http://127.0.0.1:4318
- API: http://127.0.0.1:4317
- Bot docs: http://127.0.0.1:4317/docs
- OpenAPI: http://127.0.0.1:4317/openapi.json

The dev UI proxies `/api`, `/bot`, `/health`, and `/docs` to the API, so either origin works for HTTP calls.

One process, after a build:

```bash
npm run build
npm start
```

That serves the desk and the API on port `4317` (or `PORT`).

`npm test` covers pricing, market copy, the Shopify payload, and a full candidate → approve → job run.

## Using the desk

1. **Import.** Adler House and Adler Bay are on the page immediately. Drop in a sample, or wait for a bot. **Yes** approves. **Generate & push** runs the job. With no Shopify token the job still writes copy and price, then fails with `Shopify credentials missing for {slug}`.
2. **Prompts.** Copy, SEO, and image instructions. Active prompts that are global, or assigned to that shop, are loaded into the job.
3. **Brand.** Name pool, title rules, tone, SEO pattern, default category, aspect ratio, variant sort. Per shop. **Write a sample** previews the template against the form and the saved market.
4. **Settings.** Bot key, Gemini, Vertex, optional stored OpenAI key, public base URL, and each shop’s domain, token, and cost inputs.

The admin API has no login unless you set `ADMIN_PASSWORD`. On a public host, set that or put HTTP auth in front of everything except `/health` and `/bot`.

## Bot API

Header for every `/bot/v1` route: `Authorization: Bearer <BOT_API_KEY>`.

`GET /health` is open and returns `{ "ok": true }`.

Copy the key from **Settings**, or set `BOT_API_KEY` in the environment (the environment wins).

```bash
export BOT_API_KEY=the-key-from-settings
export BASE=http://127.0.0.1:4318

curl -s $BASE/bot/v1/stores -H "Authorization: Bearer $BOT_API_KEY"

curl -s -X POST $BASE/bot/v1/candidates \
  -H "Authorization: Bearer $BOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "store": "adler-bay",
    "supplier_url": "https://detail.1688.com/offer/10001.html",
    "supplier_image_url": "https://example.com/photo.jpg",
    "cost_cny": 45,
    "currency": "CNY",
    "keyword_title": "Wool Blend Crewneck Sweater",
    "variant_map": {"Color": ["Black", "Gray"], "Size": ["S", "M", "L"]},
    "aspect_ratio": "1:1",
    "margin_pct": 55,
    "keyword_volume": 8000,
    "trend_score": 0.6
  }'

curl -s -X POST $BASE/bot/v1/candidates/CANDIDATE_ID/approve \
  -H "Authorization: Bearer $BOT_API_KEY"

curl -s -X POST $BASE/bot/v1/jobs \
  -H "Authorization: Bearer $BOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"candidate_id": "CANDIDATE_ID"}'

curl -s $BASE/bot/v1/jobs/JOB_ID -H "Authorization: Bearer $BOT_API_KEY"
```

`POST /candidates` returns `id`, `status: "candidate"`, and `store`. The same supplier URL and shop returns that row again with `idempotent: true`. `POST /jobs` returns `202` with `job_id` immediately. Poll until `published` or `failed`.

URL-only intake, no browser extension:

```bash
curl -s -X POST $BASE/bot/v1/candidates/from-url \
  -H "Authorization: Bearer $BOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"store":"adler-house","supplier_url":"https://detail.1688.com/offer/10001.html","keyword_title":"optional"}'
```

The first call fetches the page and caches the title, image, and price. Later calls for either shop reuse the cache. If the fetch fails and `keyword_title` is set, the candidate is still created and `fetch_error` explains the miss. Batch approve and queue:

```bash
curl -s -X POST $BASE/bot/v1/candidates/batch \
  -H "Authorization: Bearer $BOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"action":"approve","store":"adler-house","limit":100}'

curl -s -X POST $BASE/bot/v1/jobs \
  -H "Authorization: Bearer $BOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"store":"adler-house","limit":50}'
```

Each request handles at most 200 ids. Copy prompts sent to Gemini are clipped to a few short templates plus the shop’s brand rules.

Statuses: `candidate` → `approved` or `rejected` → `generating` → `published` or `failed`.

Optional `category` overrides the shop default for one product (a cushion in a fashion shop). `margin_pct` defaults to 55 and must be 0–90. At most three variant options.

The human page for the same calls is `/docs`.

### What a job does

1. Load the candidate, that shop’s brand, market, language, currency, duty, VAT, shipping, FX, and active prompts.
2. Write titles, description, and SEO with **Gemini** if a key is set, else **Vertex** if a key and project are set, else a deterministic template in the shop’s language.
3. Keep the supplier image. A relative URL is shown in the desk and left off the Shopify product, because Shopify cannot fetch it.
4. `POST https://{shop}/admin/api/2024-10/products.json` as a **draft**, using that shop’s domain and Admin API token (`write_products`).
5. `published` stores `shopify_product_id`. `failed` stores `error`. Copy and pricing are on the job either way.

Price:

- Landed = (CNY ÷ shop FX) + duty + shipping
- Retail before tax = landed ÷ (1 − margin)
- Retail = that figure plus the shop’s VAT

UK and DE prices are what the customer pays. Duty, VAT, and FX are editable estimates, not customs advice.

## Docker

```bash
docker compose up --build
```

The desk is on http://127.0.0.1:4317. SQLite and the encryption key live in the `moar-data` volume at `/app/data`.

Put secrets in a `.env` file next to the compose file (`BOT_API_KEY`, `GEMINI_API_KEY`, `ENCRYPTION_KEY`, `ADMIN_PASSWORD`). See `.env.example`.

## Railway

1. New project → deploy this repo with the Dockerfile (`railway.toml` points at it).
2. Add a volume mounted at `/app/data`.
3. Variables: `ENCRYPTION_KEY` (long random string), optional `BOT_API_KEY`, `GEMINI_API_KEY`, `ADMIN_PASSWORD`.
4. Shopify domain and token can be pasted in Settings after deploy. They are encrypted in SQLite.
5. Health check path is `/health`.
6. Run **one** instance. The queue and the database are local to the process.

## Fly.io

```bash
fly launch --no-deploy
fly volumes create moar_data --region iad --size 1
fly secrets set ENCRYPTION_KEY=$(openssl rand -hex 32) BOT_API_KEY=$(openssl rand -hex 24)
fly deploy
```

`fly.toml` mounts `moar_data` at `/app/data` and checks `/health`. Change the `app` name first. Keep `min_machines_running = 1` so a second machine does not write a second SQLite file.

## Environment

| Name | Role |
| --- | --- |
| `PORT` | API port. Dev script pins the API to 4317 and the UI to 4318. |
| `DATA_DIR` | SQLite directory. Default `./data`. |
| `BOT_API_KEY` | Bearer token. If empty, the desk generates one and shows it in Settings. |
| `ADMIN_PASSWORD` | If set, `/api` requires header `X-Admin-Password`. |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` | First choice for copy. |
| `GEMINI_MODEL` | Default `gemini-2.5-flash`. |
| `VERTEX_API_KEY`, `VERTEX_PROJECT`, `VERTEX_LOCATION` | Used when Gemini is unset. |
| `ENCRYPTION_KEY` | Encrypts tokens at rest. If you change it, paste tokens again. |

An OpenAI key can be pasted in Settings. It is stored and **not** sent. Copy is Gemini, then Vertex, then the template.

## Data

`data/moar.sqlite` holds shops, brands, prompts, candidates, jobs, and secrets. `data/encryption.key` is created when `ENCRYPTION_KEY` is unset. Both are gitignored. Back up the volume.

Interrupted jobs are marked failed on boot with “Server restarted before this job finished.” Run generate again.

Tokens are AES-256-GCM. Responses never include the Shopify access token.
