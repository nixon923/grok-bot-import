# Meta Launch

Creates a paused CBO campaign with 3 interest-targeted ad sets on Meta.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `META_ACCESS_TOKEN` | Yes | System-user token with the scopes below |
| `META_ACCESS_TOKEN_ADLER_HOUSE` | No | Per-store override for Adler House |
| `META_ACCESS_TOKEN_ADLER_BAY` | No | Per-store override for Adler Bay |
| `META_API_VERSION` | No | Graph API version (default: `v27.0`) |

## Required token scopes

- `ads_management` — create campaigns, ad sets, creatives, ads
- `business_management` — read ad accounts and pages under the business
- `pages_show_list` or `pages_read_engagement` — read pages to populate object_story_spec
- `instagram_basic` — only required if `instagram_actor_id` is set for a store

## Creating a system-user token

1. Business Settings → Users → System Users → Add (Admin)
2. Assign the user to the Ad Account (Manage) and the Page (Manage)
3. Click **Generate New Token** → select the app → tick the scopes above
4. Copy the token; it does not expire by default for system users

Tokens are stored in env only and never written to the database.

## Finding IDs

| ID | Where to find it |
|---|---|
| **Ad Account ID** | Business Settings → Accounts → Ad Accounts. Use the numeric ID or `act_<digits>` |
| **Page ID** | Facebook Page → About → Page transparency, or the URL `facebook.com/<handle>?sk=about` |
| **Pixel ID** | Events Manager → Data Sources → pixel → Settings |
| **Instagram Actor ID** | Business Settings → Accounts → Instagram Accounts |

## Rotating the token

1. Generate a new token in Business Settings (same user and scopes)
2. Set `META_ACCESS_TOKEN=<new-token>` in Railway environment variables
3. Redeploy (Railway picks up env changes on the next deploy)
