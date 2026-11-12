export function docsHtml(origin) {
  const base = origin || '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MOAR Import — bot API</title>
  <style>
    :root { color-scheme: light; }
    body { margin: 0; background: #f4efe6; color: #1d1914; font: 17px/1.5 Georgia, "Iowan Old Style", serif; }
    main { max-width: 760px; margin: 0 auto; padding: 48px 22px 80px; }
    h1, h2 { font-weight: 500; letter-spacing: -0.02em; }
    h1 { font-size: 2.4rem; margin-bottom: 0.2em; }
    h2 { margin-top: 2em; font-size: 1.4rem; }
    a { color: #7d2e2a; }
    code, pre { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 0.86rem; }
    pre { background: #1d1914; color: #f4efe6; padding: 14px 16px; border-radius: 10px; overflow: auto; }
    .kicker { letter-spacing: 0.14em; text-transform: uppercase; font: 600 12px/1 Outfit, system-ui, sans-serif; color: #7d2e2a; }
    table { border-collapse: collapse; width: 100%; font: 15px/1.4 Outfit, system-ui, sans-serif; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e0d5c6; vertical-align: top; }
  </style>
</head>
<body>
<main>
  <p class="kicker">MOAR Brands</p>
  <h1>Bot API</h1>
  <p>Send a candidate to a shop slug. A person answers yes or no. A job writes copy for that shop’s market and pushes a Shopify draft. Bots never switch shops — the <code>store</code> field is on every candidate and every job.</p>
  <p>Machine-readable spec: <a href="${base}/openapi.json">${base}/openapi.json</a>. The desk UI is the same origin, section Settings.</p>

  <h2>Auth</h2>
  <p>Every <code>/bot/v1</code> route needs <code>Authorization: Bearer &lt;BOT_API_KEY&gt;</code>. <code>POST /bot/v1/intake</code> and <code>GET /bot/v1/queue</code> also accept a plugin token minted in Settings. <code>GET /health</code>, <code>/docs</code>, <code>/openapi.json</code>, and <code>/extension.zip</code> are open. Take the key from Settings, or set <code>BOT_API_KEY</code> in the environment (the environment wins).</p>
  <h2>Send a product</h2>
  <p><code>POST /bot/v1/intake</code> queues a 1688, AliExpress, Temu, or Shopify product URL. Send <code>scraped</code> when the page was already read in the browser and the desk will not fetch it. The same offer and shop returns the existing job. Stages are queued, reading, cleaning, pricing, images, ready for review, then publishing when that shop auto-approves.</p>
  <pre>curl -s ${base}/health
curl -s ${base}/bot/v1/stores \\
  -H "Authorization: Bearer $BOT_API_KEY"</pre>

  <h2>Shops</h2>
  <p>Seeded on first boot. Tokens may be empty. Economics live on the shop, and the job loads them before it writes or prices.</p>
  <table>
    <tr><th>Slug</th><th>Name</th><th>Market</th><th>Language</th><th>Currency</th></tr>
    <tr><td>adler-house</td><td>Adler House</td><td>US</td><td>en</td><td>USD</td></tr>
    <tr><td>adler-bay</td><td>Adler Bay</td><td>UK</td><td>en-GB</td><td>GBP</td></tr>
  </table>
  <p>Both are fashion, with some home. UK copy says jumper, trousers, trainers, autumn, colour. US copy keeps sweater, pants, sneakers, fall, color. A German shop (<code>DE</code> / <code>de</code> / EUR) can be added in Settings.</p>

  <h2>Create a candidate</h2>
  <pre>curl -s -X POST ${base}/bot/v1/candidates \\
  -H "Authorization: Bearer $BOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "store": "adler-bay",
    "supplier_url": "https://detail.1688.com/offer/10001.html",
    "supplier_image_url": "https://example.com/photo.jpg",
    "cost_cny": 45,
    "currency": "CNY",
    "keyword_title": "Women's Wool Blend Crewneck Sweater",
    "variant_map": {"Color": ["Black", "Gray"], "Size": ["S", "M", "L"]},
    "aspect_ratio": "1:1",
    "margin_pct": 55,
    "keyword_volume": 12000,
    "trend_score": 0.8,
    "notes": "optional",
    "competitor_url": "https://example.com/p/coat",
    "competitor_price": 189,
    "category_path": "WOMEN>CLOTHING",
    "week": "2026-W45",
    "generate_images": false,
    "variant_stock": [{"options": {"Color": "Black", "Size": "S"}, "qty": 12}]
  }'</pre>
  <p>Response includes <code>id</code>, <code>status: "candidate"</code>, and <code>store</code>. The same <code>supplier_url</code> and <code>store</code> returns the existing candidate with <code>idempotent: true</code> instead of a second row. 1688 offer links are canonicalized, so tracking parameters do not create duplicates. <code>margin_pct</code> defaults to 55 and is capped at 90. At most three variant options. Optional <code>category</code> overrides the shop default for that product (useful for a cushion in a fashion shop). Optional <code>competitor_url</code>, <code>competitor_price</code>, <code>category_path</code> (such as <code>WOMEN&gt;CLOTHING</code>), <code>week</code>, <code>generate_images</code>, <code>background</code>, and <code>variant_stock</code> are stored when you send them. A variant with <code>qty: 0</code> or <code>oos: true</code> is left off the Shopify draft. If every variant is out of stock, the job fails and nothing is created. In-stock variants are created with tracked inventory, 300 unless that shop’s Settings quantity says otherwise.</p>

  <h2>Weekly 1688 suppliers and finds</h2>
  <p>Add the shop first. The same host is one supplier. Then post finds, one object or an array of up to 200. The same 1688 offer URL, including tracking parameters, updates that one row. <code>sales_30d</code> is supplier-reported, not measured by us. Import copies <code>variant_map</code>, in-stock <code>variant_stock</code>, the size chart URL, and <code>size_table</code> onto the candidate.</p>
  <pre>curl -s -X POST ${base}/bot/v1/spy/finds \\
  -H "Authorization: Bearer $BOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "offer_url": "https://detail.1688.com/offer/7123456789.html?spm=a.b",
    "supplier_ref": "shop123.1688.com",
    "image_url": "https://cbu01.alicdn.com/img/coat.jpg",
    "price_cny": 48,
    "title": "Women's wool coat",
    "season": "winter",
    "department": "women",
    "sort_source": "sales",
    "sales_30d": 1200,
    "variant_map": {"Color": ["Black", "Camel"], "Size": ["S", "M"]},
    "variant_stock": [
      {"options": {"Color": "Black", "Size": "S"}, "qty": 20},
      {"options": {"Color": "Black", "Size": "M"}, "qty": 0}
    ],
    "size_chart_image_url": "https://cbu01.alicdn.com/img/chart.jpg",
    "size_table": {"unit": "cm", "rows": [{"size": "S", "chest": 96, "length": 68}]},
    "sizing_ok": true,
    "min_order": 2,
    "ship_hours": 48,
    "tokens_used": 900
  }'</pre>

  <h2>From a URL only</h2>
  <p>When a bot has a supplier link and maybe a keyword, it does not need a browser extension. The desk fetches the page once, caches the extract, and reuses it for every shop.</p>
  <pre>curl -s -X POST ${base}/bot/v1/candidates/from-url \\
  -H "Authorization: Bearer $BOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "store": "adler-house",
    "supplier_url": "https://detail.1688.com/offer/10001.html",
    "keyword_title": "optional if the page has a title"
  }'</pre>
  <p><code>cache</code> is <code>miss</code> the first time and <code>hit</code> after that. A failed fetch still creates the candidate when <code>keyword_title</code> is present, and <code>fetch_error</code> says why. With neither a title nor a keyword, the response is <code>422</code> and nothing is stored. The same cached page can create a second candidate for <code>adler-bay</code> without fetching again.</p>

  <h2>List, approve, reject</h2>
  <pre>curl -s "${base}/bot/v1/candidates?status=candidate&amp;store=adler-bay" \\
  -H "Authorization: Bearer $BOT_API_KEY"

curl -s -X POST ${base}/bot/v1/candidates/CANDIDATE_ID/approve \\
  -H "Authorization: Bearer $BOT_API_KEY"

curl -s -X POST ${base}/bot/v1/candidates/CANDIDATE_ID/reject \\
  -H "Authorization: Bearer $BOT_API_KEY"</pre>
  <p>Statuses: <code>candidate</code> → <code>approved</code> or <code>rejected</code> → <code>generating</code> → <code>published</code> or <code>failed</code>.</p>

  <h2>Run a job</h2>
  <pre>curl -s -X POST ${base}/bot/v1/jobs \\
  -H "Authorization: Bearer $BOT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"candidate_id": "CANDIDATE_ID"}'

curl -s ${base}/bot/v1/jobs/JOB_ID \\
  -H "Authorization: Bearer $BOT_API_KEY"</pre>
  <p>The job returns <code>202</code> with <code>job_id</code> immediately. Poll until <code>status</code> is <code>published</code> or <code>failed</code>. A batch is the same endpoint with <code>candidate_ids</code> (max 200) or <code>{"store":"adler-house","limit":50}</code> to drain approved candidates. Approve many at once with <code>POST /bot/v1/candidates/batch</code> and <code>{"action":"approve","ids":["c_…"]}</code> or <code>{"action":"approve","store":"adler-house","limit":100}</code>.</p>
  <ol>
    <li>Load the candidate, that shop’s brand names and category examples, market, language, currency, and landed-cost inputs. Image prompts stay on the photo note. Title, description, and the Google SEO title use the listing prompt set and the SEO title prompt set.</li>
    <li>Write titles, description, and SEO with Gemini if a key is set, else Vertex if project and key are set, else a deterministic template in the shop language.</li>
    <li>Keep the supplier image. A relative URL is shown in the desk and left off the Shopify draft, because Shopify cannot fetch it.</li>
    <li>Create a <em>draft</em> product with <code>POST /admin/api/2024-10/products.json</code> using that shop’s domain and token.</li>
    <li>Mark the job <code>published</code> with <code>shopify_product_id</code>, or <code>failed</code> with <code>error</code>. Copy and pricing are saved on the job either way.</li>
  </ol>
  <p>Price: landed = (CNY ÷ shop FX) + duty + shipping. Retail before tax = landed ÷ (1 − margin). Retail = that figure plus the shop VAT. UK prices are what the customer pays.</p>
  <p>If the shop has no domain or token, <code>error</code> starts with “Shopify credentials missing for {slug}”. Add both in Settings and run the job again.</p>

  <h2>Errors</h2>
  <table>
    <tr><th>HTTP</th><th>When</th></tr>
    <tr><td>400</td><td>Body or query is invalid. <code>error</code> says what to fix.</td></tr>
    <tr><td>401</td><td>Missing or wrong bearer token.</td></tr>
    <tr><td>404</td><td>Unknown candidate or job.</td></tr>
    <tr><td>409</td><td>That status change is not allowed, or the candidate is not approved.</td></tr>
    <tr><td>503</td><td>No bot key is configured.</td></tr>
  </table>
</main>
</body>
</html>`;
}
