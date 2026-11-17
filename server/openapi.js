export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'MOAR Import bot API',
    version: '0.1.0',
    description:
      'Submit a supplier candidate to a shop slug, approve it, and run a job. Every candidate carries its store. Bots do not switch shops. Copy uses Gemini, then Vertex, then a market template. The Shopify push creates a draft, or the job fails with a clear error when that shop has no token.',
  },
  servers: [{ url: '/' }],
  tags: [{ name: 'bot' }, { name: 'meta' }],
  components: {
    securitySchemes: {
      bearer: { type: 'http', scheme: 'bearer' },
    },
    schemas: {
      CandidateInput: {
        type: 'object',
        required: ['store', 'supplier_url', 'keyword_title'],
        properties: {
          store: { type: 'string', example: 'adler-house' },
          supplier_url: { type: 'string', format: 'uri' },
          supplier_image_url: { type: 'string' },
          cost_cny: { type: 'number', example: 45 },
          currency: { type: 'string', example: 'CNY' },
          keyword_title: { type: 'string' },
          variant_map: {
            type: 'object',
            additionalProperties: { type: 'array', items: { type: 'string' } },
            example: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
          },
          size_chart_url: { type: 'string' },
          aspect_ratio: { type: 'string', example: '1:1' },
          margin_pct: { type: 'number', example: 55 },
          keyword_volume: { type: 'integer' },
          trend_score: { type: 'number' },
          notes: { type: 'string' },
          category: { type: 'string', description: 'Optional override of the shop default category.' },
          competitor_url: { type: 'string', description: 'Optional original or competitor product link.' },
          competitor_price: { type: 'number', description: 'Optional competitor selling price in the shop currency.' },
          category_path: { type: 'string', example: 'WOMEN>CLOTHING', description: 'Optional category path such as WOMEN>CLOTHING.' },
          week: { type: 'string', example: '2026-W45', description: 'Optional week tag. week_tag is accepted too.' },
          generate_images: { type: 'boolean', description: 'Optional. Image generation stays off unless this is true.' },
          background: { type: 'string', description: 'Optional named background from that category.' },
          variant_stock: {
            type: 'array',
            description: 'Optional per-variant supplier stock. Qty 0 or oos true is not created. If every variant is out of stock the job fails.',
            items: {
              type: 'object',
              properties: {
                options: { type: 'object', additionalProperties: { type: 'string' } },
                qty: { type: 'integer' },
                oos: { type: 'boolean' },
              },
            },
          },
        },
      },
      Error: {
        type: 'object',
        properties: { error: { type: 'string' } },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['meta'],
        summary: 'Liveness',
        responses: { 200: { description: '{ ok: true }' } },
      },
    },
    '/bot/v1/stores': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Shops a bot can target',
        responses: { 200: { description: 'Store profiles without tokens' } },
      },
    },
    '/bot/v1/candidates': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'List candidates',
        parameters: [
          {
            name: 'status',
            in: 'query',
            schema: {
              type: 'string',
              enum: ['candidate', 'approved', 'rejected', 'generating', 'published', 'failed'],
            },
          },
          { name: 'store', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Candidates, each with store slug' } },
      },
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Create a candidate',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/CandidateInput' } } },
        },
        responses: {
          201: { description: 'Created. Body includes id, status, and store.' },
          400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/bot/v1/candidates/from-url': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Create a candidate from a supplier URL. Cached after the first fetch.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['store', 'supplier_url'],
                properties: {
                  store: { type: 'string', example: 'adler-house' },
                  supplier_url: { type: 'string' },
                  keyword_title: { type: 'string' },
                  margin_pct: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Created from the page or the keyword' },
          200: { description: 'Existing candidate for this store and supplier URL' },
          422: { description: 'No title on the page and no keyword_title' },
        },
      },
    },
    '/bot/v1/candidates/batch': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Approve or reject many candidates',
        responses: { 200: { description: '{ action, updated, ids }' } },
      },
    },
    '/bot/v1/candidates/{id}/approve': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Approve a candidate',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Approved candidate' }, 409: { description: 'Illegal transition' } },
      },
    },
    '/bot/v1/candidates/{id}/reject': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Reject a candidate',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Rejected candidate' }, 409: { description: 'Illegal transition' } },
      },
    },
    '/bot/v1/jobs': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Queue generate-and-push',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['candidate_id'],
                properties: { candidate_id: { type: 'string' } },
              },
            },
          },
        },
        responses: { 202: { description: '{ job_id, status, store }' } },
      },
    },
    '/bot/v1/spy/signals': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Spy signals since a timestamp. Season fw includes all-season.',
        parameters: [
          { name: 'since', in: 'query', schema: { type: 'string' } },
          { name: 'cohort', in: 'query', schema: { type: 'string' } },
          { name: 'season', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Ranked signals' } },
      },
    },
    '/bot/v1/spy/stores': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Add competitor domains',
        responses: { 201: { description: 'Stores saved' } },
      },
    },
    '/bot/v1/spy/suppliers': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Saved 1688 supplier shops',
        responses: { 200: { description: 'Suppliers' } },
      },
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Add one supplier or up to 200. Idempotent on host.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                oneOf: [
                  { type: 'object', required: ['shop_url'], properties: { shop_url: { type: 'string' }, category: { type: 'string' }, note: { type: 'string' } } },
                  { type: 'array', maxItems: 200, items: { type: 'object' } },
                ],
              },
              example: { shop_url: 'https://shop123.1688.com/page/offerlist.htm', category: 'knit', note: 'trusted' },
            },
          },
        },
        responses: { 201: { description: '{ suppliers }' }, 400: { description: 'Bad URL or more than 200' } },
      },
    },
    '/bot/v1/spy/finds': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Save one Weekly 1688 find or up to 200. Idempotent on the canonical offer URL. sales_30d is supplier-reported.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['offer_url', 'supplier_ref'],
                properties: {
                  offer_url: { type: 'string' },
                  supplier_ref: { type: 'string' },
                  image_url: { type: 'string' },
                  price_cny: { type: 'number' },
                  title: { type: 'string' },
                  season: { type: 'string', enum: ['winter', 'summer', 'evergreen'] },
                  department: { type: 'string', enum: ['women', 'men', 'home', 'misc'] },
                  sort_source: { type: 'string', enum: ['comprehensive', 'sales', 'newest'] },
                  sales_30d: { type: 'number', description: 'Supplier-reported 30-day sales on 1688.' },
                  variant_map: { type: 'object' },
                  variant_stock: { type: 'array' },
                  size_chart_image_url: { type: 'string' },
                  size_table: { type: 'object' },
                  sizing_ok: { type: 'boolean' },
                  sizing_note: { type: 'string' },
                  min_order: { type: 'integer' },
                  ship_hours: { type: 'integer' },
                  tokens_used: { type: 'integer' },
                  notes: { type: 'string' },
                },
              },
              example: {
                offer_url: 'https://detail.1688.com/offer/7123456789.html?spm=a.b',
                supplier_ref: 'shop123.1688.com',
                image_url: 'https://cbu01.alicdn.com/img/coat.jpg',
                price_cny: 48,
                title: "Women's wool coat",
                season: 'winter',
                department: 'women',
                sort_source: 'sales',
                sales_30d: 1200,
                variant_map: { Color: ['Black', 'Camel'], Size: ['S', 'M'] },
                variant_stock: [
                  { options: { Color: 'Black', Size: 'S' }, qty: 20 },
                  { options: { Color: 'Black', Size: 'M' }, qty: 0 },
                ],
                size_chart_image_url: 'https://cbu01.alicdn.com/img/chart.jpg',
                size_table: { unit: 'cm', rows: [{ size: 'S', chest: 96, length: 68 }] },
                sizing_ok: true,
                sizing_note: 'Chart matches the sample.',
                min_order: 2,
                ship_hours: 48,
                tokens_used: 900,
                notes: 'From the sales sort.',
              },
            },
          },
        },
        responses: { 201: { description: 'Saved find or finds' }, 400: { description: 'Unknown supplier, bad URL, or more than 200' } },
      },
    },
    '/bot/v1/spy/products/{id}/class': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Manually override a Spy product season and department. Later crawls keep the override.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'Updated class' } },
      },
    },
    '/bot/v1/spy/approve': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Approve a spy product into a shop as a Picks candidate',
        responses: { 201: { description: 'Candidate id' } },
      },
    },
    '/bot/v1/intake': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Queue a product. Bearer is the bot key or a plugin token. A scraped body skips the fetch. The same normalized URL and shop returns the existing job.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              example: {
                url: 'https://detail.1688.com/offer/7123456789.html',
                source: 'ai-plugin',
                scraped: {
                  title: "Women's wool coat",
                  price: 48,
                  currency: 'CNY',
                  images: ['https://cbu01.alicdn.com/img/coat.jpg'],
                  variants: [{ name: 'Black / M', sku: 'BLK-M', stock: 12, price: 48 }],
                },
              },
            },
          },
        },
        responses: { 201: { description: '{ jobs }' }, 401: { description: 'Bad token' } },
      },
    },
    '/bot/v1/queue': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Intake jobs. filter=all|mine|failed.',
        responses: { 200: { description: '{ jobs, grouped, needs_you }' } },
      },
    },
    '/bot/v1/queue/{id}': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'One intake job, including generated copy, images, tokens, and Kie credits.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '{ job }' }, 404: { description: 'Missing' } },
      },
      delete: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Delete a queue job.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '{ id, deleted }' } },
      },
    },
    '/bot/v1/queue/{id}/skip': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Skip a queue job. It leaves the Needs you list.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '{ job }' } },
      },
    },
    '/bot/v1/queue/{id}/run-images': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Run Kie images for one job. For a single test, not the whole queue.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '{ images, job }' } },
      },
    },
    '/bot/v1/spy/stores': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Spy stores with product_count, new_this_week, folder_path, last_crawl, and crawl_status.',
        responses: { 200: { description: '{ stores }' } },
      },
    },
    '/bot/v1/jobs/{id}': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Job status, copy, pricing, and Shopify id or error',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Job' }, 404: { description: 'Missing' } },
      },
    },
    '/bot/v1/v2/import': {
      post: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Import one or many items via the v2 pipeline',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['items'],
            properties: {
              items: { type: 'array', items: { type: 'object', properties: {
                url: { type: 'string' },
                payload: { type: 'object' },
                stores: { type: 'array', items: { type: 'string' } },
                images: { type: 'object', properties: { mode: { type: 'string' }, aspect: { type: 'string' } } },
                tags: { type: 'array', items: { type: 'string' } },
                keywords: { type: 'string' },
              } } },
            },
          } } },
        },
        responses: { 200: { description: '{ imports: [{ group_id, jobs }] }' } },
      },
    },
    '/bot/v1/v2/digest': {
      get: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Daily digest: lane counts, open doubts, failed, learned rules',
        parameters: [{ name: 'since', in: 'query', schema: { type: 'string' } }],
        responses: { 200: { description: '{ lanes, doubts, failed, learned_rules } ≤ 4 KB' } },
      },
    },
    '/bot/v1/v2/doubts': {
      get: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Open doubts (compact)',
        parameters: [
          { name: 'store', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
        ],
        responses: { 200: { description: '{ doubts }' } },
      },
    },
    '/bot/v1/v2/doubts/{id}/answer': {
      post: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Answer a doubt',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { answer: { type: 'string' }, remember: { type: 'boolean' } } } } } },
        responses: { 200: { description: '{ ok, id }' } },
      },
    },
    '/bot/v1/v2/doubts/{id}/escalate': {
      post: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Escalate a doubt to the owner',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { note: { type: 'string' } } } } } },
        responses: { 200: { description: '{ ok }' } },
      },
    },
    '/bot/v1/v2/items/{id}': {
      patch: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Edit fields on an import job (records edit_events)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          seo_title: { type: 'string' },
          variants: { type: 'array' },
          tags: { type: 'array', items: { type: 'string' } },
          keywords: { type: 'string' },
        } } } } },
        responses: { 200: { description: '{ ok, edits }' } },
      },
    },
    '/bot/v1/v2/items/batch': {
      post: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Batch action: retry, skip, regenerate_copy',
        requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['ids', 'action'], properties: {
          ids: { type: 'array', items: { type: 'string' } },
          action: { type: 'string', enum: ['retry', 'skip', 'regenerate_copy'] },
        } } } } },
        responses: { 200: { description: '{ ok, updated }' } },
      },
    },
    '/bot/v1/v2/rules': {
      get: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'List learn rules',
        parameters: [{ name: 'store', in: 'query', schema: { type: 'string' } }],
        responses: { 200: { description: '{ rules }' } },
      },
      post: {
        tags: ['bot-v2'],
        security: [{ bearer: [] }],
        summary: 'Add a learn rule',
        requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['text'], properties: {
          store: { type: 'string', default: '*' },
          scope: { type: 'string' },
          text: { type: 'string' },
        } } } } },
        responses: { 200: { description: '{ id }' } },
      },
    },
  },
};
