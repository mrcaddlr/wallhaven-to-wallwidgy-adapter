# Wallhaven → WallWidgy adapter

A small Cloudflare Worker that turns Wallhaven search results into the JSON format expected by WallWidgy's custom wallpaper source.

It exposes three routes:

- `/index.json` — wallpaper catalogue
- `/cache/{wallpaper-id}` — thumbnail image
- `/main/{wallpaper-id}` — full wallpaper image

**Safety filter:** the adapter hard-codes Wallhaven's `purity=100` setting, so it only requests SFW results. It also requests all three Wallhaven categories (`categories=111`).

## Deploy to Cloudflare

1. Create a free Cloudflare account and open **Workers & Pages**.
2. Create a Worker named `wallhaven-to-wallwidgy-adapter`.
3. Replace the starter code with the contents of [`worker.js`](./worker.js), then deploy.
4. Open the Worker settings and add a secret named `WALLHAVEN_API_KEY` if you want to use your own Wallhaven API key. The value goes in Cloudflare's secret editor, **not in this repository**.
5. Your WallWidgy source URL will be:

   `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/index.json`

You can also deploy with Wrangler:

```sh
npm install -g wrangler
wrangler login
wrangler deploy
wrangler secret put WALLHAVEN_API_KEY
```

Run the secret command when you have your API key. Wrangler prompts for the value securely. Do not commit the key to GitHub or paste it into chat.

## Wallhaven catalogue

The default `/index.json` endpoint serves the persistent D1 catalogue. A scheduled crawl fetches 10 Wallhaven pages per run (up to 240 wallpapers), then continues from the next page on the next scheduled run. This keeps API request bursts modest while allowing the crawler to traverse every page Wallhaven reports. It reads Wallhaven's reported `meta.last_page` and continues until the API reports the end. There is no hard-coded total-page ceiling in the crawler.

The catalogue is refreshed every 24 hours. Existing entries remain available while a refresh is in progress. Only SFW results are stored (`purity=100`, all three categories).

### D1 setup and deployment

The Worker requires a D1 database named `wallhaven-catalog`, bound as `DB`. The configured database ID is in `wrangler.toml`.

Apply the schema once:

```sh
wrangler d1 migrations apply wallhaven-catalog --remote
wrangler deploy
```

The Worker uses a one-minute Cron Trigger to continue crawling in batches. The first request to an empty catalogue also starts an initial batch in the background.

For ad-hoc searches, `q`, `pages`, `sorting`, and `order` still use the direct API path. That path is limited to 50 pages per request to stay within the Worker subrequest budget.

## Private nekos.best source

The Worker also supports a **private, personal-use** nekos.best source. It does not cache or rehost nekos.best images: the catalogue response is marked `private, no-store`, and image requests are redirected to the original nekos.best asset URL. The source is protected by a secret token in its URL. Do not share that URL publicly.

1. In Cloudflare, open this Worker → **Settings** → **Variables and Secrets**.
2. Add a **Secret** named `NEKOS_PRIVATE_TOKEN`. Use a long, randomly generated URL-safe value (letters, numbers, `-`, and `_`).
3. Save and deploy the Worker.
4. Use this WallWidgy source URL, replacing the token with the exact value you saved:

   `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/nekos/YOUR_PRIVATE_TOKEN/index.json`

The default category is `neko`. You can choose a category and request 1–20 results:

```text
https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/nekos/YOUR_PRIVATE_TOKEN/index.json?category=waifu&amount=20
```

Supported categories are the four image categories (`husbando`, `kitsune`, `neko`, `waifu`) and the GIF categories documented by nekos.best. Each catalogue request fetches a fresh result set. No catalogue or image caching is performed for this source.

**Important:** the token is a password. Keep the source URL private and do not commit the token to GitHub. nekos.best prohibits public redistribution of API metadata and caching, downloading, rehosting, or bulk extraction of image/GIF assets. This private route is designed to avoid those actions; it is not a public catalogue or image mirror. See the [nekos.best Terms](https://docs.nekos.best/legal/tos) and [FAQ](https://docs.nekos.best/getting-started/faq).

## Notes

- The API key is optional for this SFW-only catalogue. If configured, the Worker sends it to Wallhaven in the `X-API-Key` header.
- The Worker never returns the API key to the app or browser.
- Catalogue responses are cached for 5 minutes. Image responses are cached for 7 days.
- Wallhaven API documentation: https://www.whvn.cc/help/api
- WallWidgy custom source expects an `index.json` array with `file_name`, `file_cache_name`, `file_main_name`, dimensions, resolution, orientation, timestamp, and category fields.
