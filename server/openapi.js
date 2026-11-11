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
    '/bot/v1/spy/finds': {
      post: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Save a Weekly 1688 find for a supplier already on the list',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['offer_url', 'supplier_ref'],
                properties: {
                  offer_url: { type: 'string' },
                  image_url: { type: 'string' },
                  price_cny: { type: 'number' },
                  title: { type: 'string' },
                  season: { type: 'string', enum: ['winter', 'summer', 'evergreen'] },
                  department: { type: 'string', enum: ['women', 'men', 'home', 'misc'] },
                  supplier_ref: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Saved find' }, 400: { description: 'Unknown supplier or bad URL' } },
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
    '/bot/v1/jobs/{id}': {
      get: {
        tags: ['bot'],
        security: [{ bearer: [] }],
        summary: 'Job status, copy, pricing, and Shopify id or error',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Job' }, 404: { description: 'Missing' } },
      },
    },
  },
};
