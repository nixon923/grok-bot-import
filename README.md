# MOAR Import

Desk for MOAR Brands product intake. A bot posts a supplier candidate to a shop slug. A person answers yes or no. The desk writes market-specific copy and pushes a **draft** product to that shop’s Shopify store.

Sections: **Import**, **Prompts** (image creatives), **Copy** (title, description, SEO), **Brand**, **Settings**.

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

1. **Import.** One product at a time. Big photo, shop, cost, margin, volume, and trend. **Yes** / **No** (or Y / N, or swipe right / left). Arrows skip. Default filter is candidates. List view is optional. **Generate & push** stays on approved rows. With no Shopify token the job still writes copy and price, then fails with `Shopify credentials missing for {slug}`.
2. **Prompts.** Image creative prompts only: name, category tags, body, optional shop, active.
3. **Copy.** Listing system + user prompt, and SEO title system + user prompt. Seeded from the owner pipeline. Jobs fill the placeholders. Restore puts the seed text back.
4. **Brand.** Per shop, per category (`women:tops:All:All` and similar): brand names, title examples, description examples. Adler House and Adler Bay start with the same live names (women tops LAca, Penelope, AvAcra, Luciel, Rosella, Odessa; women shoes A%lise; men tops Blake Holloway).
5. **Settings.** Bot key, Gemini, Vertex, optional stored OpenAI key, public base URL, and each shop’s domain, token, and cost inputs.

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

Each request handles at most 200 ids. A job sends the full listing prompt, then the SEO title prompt, with that shop’s brand names and examples filled in. No key means the market template.

Statuses: `candidate` → `approved` or `rejected` → `generating` → `published` or `failed`.

Optional `category` overrides the shop default for one product (a cushion in a fashion shop). `margin_pct` defaults to 55 and must be 0–90. At most three variant options.

The human page for the same calls is `/docs`.

### What a job does

1. Load the candidate, that shop’s brand names and category examples, market, language, currency, duty, VAT, shipping, FX, the listing and SEO prompt sets, and active image prompts.
2. Write titles and description from the listing prompt, then the Google SEO title from the SEO prompt. **Gemini** if a key is set, else **Vertex** if a key and project are set, else a deterministic template in the shop’s language.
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

On boot the process adds columns and tables that are missing. Nothing is deleted. New candidate columns (`competitor_url`, `competitor_price`, `category_path`, `week_tag`, `generate_images`, `background_key`, `variant_stock_json`, `example`) and shop columns (`payment_fee_pct`, `payment_fee_fixed`, `platform_fee_pct`, `inventory_qty`, `last_brand_name`) are added with defaults, so existing rows stay. Image prompt categories, backgrounds, and brand overrides are new tables. The owner’s category prompts are inserted only when that path is missing, so later edits stay. Example picks are inserted once and are marked example. Remove them from Picks; they are not recreated. Adler House and Adler Bay still holding the original seed names (`Adler House` / `House of Adler`, `Adler Bay` / `Adler Bay Studio`) are filled with the live name pools above. A shop whose names were already edited keeps those names, wrapped in one category with a blank key. Listing and SEO prompt text is inserted only when that row is missing. Unedited copy/seo rows from the first desk (`p_catalog_description`, `p_search_title`, `p_adler_house_spelling`, `p_adler_bay_spelling`) are marked `retired` and hidden. A copy/seo row you edited stays in SQLite and is not sent to the model. Restart once after deploy. No manual SQL.

## Fly.io

```bash
fly launch --no-deploy
fly volumes create moar_data --region iad --size 1
fly secrets set ENCRYPTION_KEY=$(openssl rand -hex 32) BOT_API_KEY=$(openssl rand -hex 24)
fly deploy
```

`fly.toml` mounts `moar_data` at `/app/data` and checks `/health`. Change the `app` name first. Keep `min_machines_running = 1` so a second machine does not write a second SQLite file.

## Desk

The desk is a dark hub. Spy opens with the sidebar closed so the feed has the width; `Cmd/Ctrl+\` brings it back, and `Cmd/Ctrl+K` jumps between sections. On a phone the same sections sit in a bottom bar.

Spy opens on AI Picks, then the entire feed, the top 200 best sellers, and the 200 most recently added. My Feeds is our own catalogs. AI Picks is a deterministic weekly score with no model call. Accept sends a candidate into the queue and does not publish. `GET/PATCH /bot/v1/stores/:slug/settings` edits the store sheet. Suggested price is landed COGS divided by the store’s COGS %. A launch COGS % applies until its end date. Season is Winter, Summer, or Evergreen. Department is Women, Men, Home, or Misc. The class is stored on the product (`class_season`, `class_department`) from title, type, tags, and the store category. Version 1 of that classifier is deterministic and does not call a model. Anything it cannot tell is Evergreen or Misc and marked low confidence. `POST /api/spy/products/:id/class` (and the same path under `/bot/v1`) sets a manual class that the next crawl will not overwrite.

Cards show the photo, the price, and the compare-at price in the store’s currency. The photo is a real image pointed at the store’s CDN. Clicking it opens the competitor product. `A` sends the focused card to Picks. `S` skips it.

Weekly 1688 Finds is a list you curate. Add a supplier shop URL, then Grok can `POST /bot/v1/spy/finds` with `offer_url`, `image_url`, `price_cny`, `title`, `season`, `department`, and `supplier_ref` (the saved supplier’s id or host). Send to Import drops that offer into the existing candidate queue. The desk does not fetch 1688 itself.

## Environment

| Name | Role |
| --- | --- |
| `PORT` | API port. Dev script pins the API to 4317 and the UI to 4318. |
| `DATA_DIR` | SQLite directory. Default `./data`. |
| `SPY_INTERVAL_HOURS` | How often the in-process Spy refresh runs. Default 24. |
| `SPY_CONCURRENCY` | Stores fetched at once. Default 4. |
| `SPY_DELAY_MS` | Pause between requests to one store. Default 400. |
| `SPY_CRON` | Set to `0` to turn the daily Spy refresh off. |
| `BOT_API_KEY` | Bearer token. If empty, the desk generates one and shows it in Settings. |
| `ADMIN_PASSWORD` | If set, `/api` requires header `X-Admin-Password`. |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` | First choice for copy. |
| `GEMINI_MODEL` | Default `gemini-2.5-flash`. Also used to score supplier photos. |
| `GEMINI_IMAGE_MODEL` | Default `gemini-2.5-flash-image`. Used only when a card has Generate images on. |
| `MOAR_MODEL_MOCK` | Set to `1` for a local demo. Results are labeled Mock model and are not Gemini output. |
| `VERTEX_API_KEY`, `VERTEX_PROJECT` or `VERTEX_PROJECT_ID`, `VERTEX_LOCATION` | Used when Gemini is unset. `VERTEX_PROJECT_ID` is the same project id some Vertex setups already export. |
| `GOOGLE_APPLICATION_CREDENTIALS_JSON` | Vertex service-account JSON. Wins over the API key. You can paste the same JSON in Settings instead; it is encrypted in SQLite. |
| `ENCRYPTION_KEY` | Encrypts tokens at rest. If you change it, paste tokens again. |

An OpenAI key can be pasted in Settings. It is stored and **not** sent. Copy is Gemini, then Vertex, then the template.

## Data

`data/moar.sqlite` holds shops, brands, prompts, candidates, jobs, and secrets. `data/encryption.key` is created when `ENCRYPTION_KEY` is unset. Both are gitignored. Back up the volume.

Interrupted jobs are marked failed on boot with “Server restarted before this job finished.” Run generate again.

Tokens are AES-256-GCM. Responses never include the Shopify access token.
