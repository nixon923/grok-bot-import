# MOAR Send

One heart on a 1688, AliExpress, Temu, or Shopify product page. The click reads the page in the browser and posts it to `/bot/v1/intake`, so the desk does not fetch the page again.

Install: Settings on the desk has a download link for `extension.zip`. Unzip it, open `chrome://extensions`, turn on Developer mode, and choose Load unpacked.

Options: desk URL (for example `https://moarbrands.com`) and a plugin token from Settings. The token is shown once when it is minted.

If you already have a plugin that posts product JSON, point that plugin at `POST /bot/v1/intake` with `Authorization: Bearer <plugin token>`. A single product object is enough: `url` or `productUrl`, plus `title`, `price`, `images`, `variants`, and an optional `size_table`. The other plugin’s source was not readable from this environment, so this adapter is generic rather than a line-by-line port. Do not put a saved token in the page.
