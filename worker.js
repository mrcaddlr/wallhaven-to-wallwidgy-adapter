const WALLHAVEN_API = "https://wallhaven.cc/api/v1";
const CACHE_SECONDS = 300;
const IMAGE_CACHE_SECONDS = 604800;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "access-control-max-age": "86400",
  };
}

function safeId(value) {
  return /^[a-zA-Z0-9]+$/.test(value || "") ? value : null;
}

async function apiFetch(path, params, env) {
  const url = new URL(path, WALLHAVEN_API + "/");
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = { accept: "application/json" };
  if (env.WALLHAVEN_API_KEY) {
    headers["X-API-Key"] = env.WALLHAVEN_API_KEY;
  }

  const response = await fetch(url, { headers });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error("Wallhaven API returned " + response.status + ": " + detail.slice(0, 300));
  }
  return response.json();
}

function toWallpaper(item) {
  const width = Number(item.dimension_x || 0);
  const height = Number(item.dimension_y || 0);
  const orientation = width === height ? "square" : width > height ? "landscape" : "portrait";
  const created = Date.parse(item.created_at || "");
  const category = item.category || "general";

  return {
    file_name: item.id + ".jpg",
    file_cache_name: item.id,
    file_main_name: item.id,
    width,
    height,
    resolution: item.resolution || (width + "x" + height),
    orientation,
    timestamp: item.created_at || new Date().toISOString(),
    category,
    data: {
      source: "Wallhaven",
      uploader: item.uploader?.username || "",
      tags: Array.isArray(item.tags) ? item.tags.map(tag => tag.name) : [],
    },
  };
}

async function getDirectIndex(request, env, ctx) {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
  const sortingOptions = new Set(["date_added", "relevance", "views", "favorites", "toplist"]);
  const requestedSort = url.searchParams.get("sorting") || "date_added";
  const sorting = sortingOptions.has(requestedSort) ? requestedSort : "date_added";
  const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
  const pages = Math.min(50, Math.max(1, Number.parseInt(url.searchParams.get("pages") || "5", 10) || 5));

  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const pageResults = await Promise.all(
    Array.from({ length: pages }, (_, index) =>
      apiFetch("search", {
        q,
        categories: "111",
        purity: "100",
        sorting,
        order,
        page: index + 1,
      }, env)
    )
  );

  const seen = new Set();
  const wallpapers = [];
  for (const result of pageResults) {
    for (const item of result.data || []) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      wallpapers.push(toWallpaper(item));
    }
  }

  const response = json(wallpapers, 200, {
    ...corsHeaders(),
    "cache-control": "public, max-age=" + CACHE_SECONDS,
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}



const WALLHAVEN_BATCH_SIZE = 10;
const CATALOG_REFRESH_SECONDS = 86400;

async function saveCatalogBatch(env, results, pageStart, crawlStartedAt) {
  const statements = [];
  for (let i = 0; i < results.length; i++) {
    const page = pageStart + i;
    for (const item of results[i].data || []) {
      if (!item?.id) continue;
      const wallpaper = toWallpaper(item);
      statements.push(env.DB.prepare(
        "INSERT INTO wallpapers (id, payload, page, timestamp, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, page=excluded.page, timestamp=excluded.timestamp, updated_at=excluded.updated_at"
      ).bind(item.id, JSON.stringify(wallpaper), page, wallpaper.timestamp, crawlStartedAt));
    }
  }
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
}

async function runCrawlBatch(env) {
  const now = Math.floor(Date.now() / 1000);
  let state = await env.DB.prepare("SELECT * FROM crawl_state WHERE id = 'default'").first();

  if (!state) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO crawl_state (id, next_page, last_page, status, next_run_at, crawl_started_at) VALUES ('default', 1, NULL, 'running', 0, ?)"
    ).bind(new Date().toISOString()).run();
    state = await env.DB.prepare("SELECT * FROM crawl_state WHERE id = 'default'").first();
  }

  if (Number(state.next_run_at || 0) > now) return;
  if (state.status === "complete" && Number(state.next_run_at || 0) <= now) {
    const startedAt = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE crawl_state SET next_page=1, status='running', crawl_started_at=?, next_run_at=0 WHERE id='default'"
    ).bind(startedAt).run();
    state = await env.DB.prepare("SELECT * FROM crawl_state WHERE id='default'").first();
  }

  const startPage = Math.max(1, Number(state.next_page || 1));
  const sorting = "date_added";
  const order = "desc";
  let lastPage = Number(state.last_page || 0);
  const results = [];

  if (startPage === 1) {
    const first = await apiFetch("search", {
      categories: "111", purity: "100", sorting, order, page: 1
    }, env);
    results.push(first);
    lastPage = Math.max(1, Number(first.meta?.last_page || 1));
  }

  const batchStart = startPage === 1 ? 2 : startPage;
  const batchEnd = Math.min(lastPage, startPage + WALLHAVEN_BATCH_SIZE - 1);
  if (batchStart <= batchEnd) {
    const pages = await Promise.all(
      Array.from({ length: batchEnd - batchStart + 1 }, (_, index) =>
        apiFetch("search", {
          categories: "111", purity: "100", sorting, order, page: batchStart + index
        }, env)
      )
    );
    results.push(...pages);
  }

  const crawlStartedAt = state.crawl_started_at || new Date().toISOString();
  // Store each result page with its actual page number.
  const firstPageNumber = startPage === 1 ? 1 : batchStart;
  await saveCatalogBatch(env, results, firstPageNumber, crawlStartedAt);

  if (batchEnd >= lastPage) {
    await env.DB.prepare("DELETE FROM wallpapers WHERE updated_at < ?").bind(crawlStartedAt).run();
    await env.DB.prepare(
      "UPDATE crawl_state SET next_page=1, last_page=?, status='complete', next_run_at=?, crawl_started_at=NULL, updated_at=? WHERE id='default'"
    ).bind(lastPage, now + CATALOG_REFRESH_SECONDS, new Date().toISOString()).run();
  } else {
    await env.DB.prepare(
      "UPDATE crawl_state SET next_page=?, last_page=?, status='running', crawl_started_at=?, updated_at=? WHERE id='default'"
    ).bind(batchEnd + 1, lastPage, crawlStartedAt, new Date().toISOString()).run();
  }
}

async function getStoredIndex(request, env, ctx) {
  let result = await env.DB.prepare(
    "SELECT payload FROM wallpapers ORDER BY timestamp DESC, id ASC"
  ).all();
  let wallpapers = (result.results || []).map(row => JSON.parse(row.payload));

  if (wallpapers.length === 0) {
    await runCrawlBatch(env);
    result = await env.DB.prepare(
      "SELECT payload FROM wallpapers ORDER BY timestamp DESC, id ASC"
    ).all();
    wallpapers = (result.results || []).map(row => JSON.parse(row.payload));
  }

  return json(wallpapers, 200, {
    ...corsHeaders(),
    "cache-control": "no-store",
  });
}

async function getIndex(request, env, ctx) {
  const url = new URL(request.url);
  const hasCustomSearch = ["q", "pages", "sorting", "order"].some(key => url.searchParams.has(key));
  return hasCustomSearch
    ? getDirectIndex(request, env, ctx)
    : getStoredIndex(request, env, ctx);
}

async function getWallpaperDetails(id, env) {
  const cache = caches.default;
  const key = new Request("https://wallwidgy-adapter-cache.invalid/details/" + id);
  const cached = await cache.match(key);
  if (cached) return cached.json();

  const result = await apiFetch("w/" + id, {}, env);
  if (!result.data?.path) throw new Error("Wallhaven did not return image details.");

  const details = {
    path: result.data.path,
    thumbs: result.data.thumbs || {},
  };
  await cache.put(key, new Response(JSON.stringify(details), {
    headers: { "cache-control": "public, max-age=3600" },
  }));
  return details;
}

async function getImage(id, kind, env, request) {
  const cache = caches.default;
  const cacheKey = new Request("https://wallwidgy-adapter-cache.invalid/" + kind + "/" + id);
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set("access-control-allow-origin", "*");
    return request.method === "HEAD"
      ? new Response(null, { status: cached.status, headers })
      : new Response(cached.body, { status: cached.status, headers });
  }

  const details = await getWallpaperDetails(id, env);
  const imageUrl = kind === "main"
    ? details.path
    : (details.thumbs.large || details.thumbs.original || details.thumbs.small || details.path);

  const upstream = await fetch(imageUrl, { headers: { accept: "image/avif,image/webp,image/*,*/*" } });
  if (!upstream.ok) {
    return json({ error: "Could not retrieve the wallpaper image." }, upstream.status, corsHeaders());
  }

  const headers = new Headers(upstream.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("cache-control", "public, max-age=" + IMAGE_CACHE_SECONDS);
  headers.set("x-content-type-options", "nosniff");

  const response = new Response(upstream.body, { status: upstream.status, headers });
  await cache.put(cacheKey, response.clone());

  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers })
    : response;
}


const NEKOS_API = "https://nekos.best/api/v2";
const NEKOS_CATEGORIES = new Set([
  "husbando", "kitsune", "neko", "waifu",
  "angry", "baka", "bite", "bleh", "blowkiss", "blush", "bonk", "bored",
  "carry", "clap", "confused", "cry", "cuddle", "dance", "facepalm", "feed",
  "handhold", "handshake", "happy", "highfive", "hug", "kabedon", "kick",
  "kiss", "lappillow", "laugh", "lurk", "nod", "nom", "nope", "nya", "pat",
  "peck", "poke", "pout", "punch", "run", "salute", "shake", "shoot",
  "shocked", "shrug", "sip", "slap", "sleep", "smile", "smug", "spin",
  "stare", "tableflip", "teehee", "think", "thumbsup", "tickle", "wag",
  "wave", "wink", "yawn", "yeet"
]);

function encodeAssetUrl(value) {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeAssetUrl(value) {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const url = new URL(atob(padded + "=".repeat((4 - padded.length % 4) % 4)));
    if (url.origin !== "https://nekos.best") return null;
    if (!/^\/api\/v2\/[a-z]+\/[0-9a-f-]+\.(png|gif)$/i.test(url.pathname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function nekosTokenFromPath(pathname) {
  return pathname.match(/^\/nekos\/([A-Za-z0-9_-]{24,})\//)?.[1] || null;
}

async function getNekosIndex(request, env, token) {
  if (!env.NEKOS_PRIVATE_TOKEN || token !== env.NEKOS_PRIVATE_TOKEN) {
    return json({ error: "Nekos.best private source is not configured or the URL token is invalid." }, 403, corsHeaders());
  }

  const url = new URL(request.url);
  const category = (url.searchParams.get("category") || "neko").toLowerCase();
  if (!NEKOS_CATEGORIES.has(category)) {
    return json({ error: "Unknown nekos.best category." }, 400, corsHeaders());
  }

  const amount = Math.min(20, Math.max(1, Number.parseInt(url.searchParams.get("amount") || "20", 10) || 20));
  const upstream = await fetch(NEKOS_API + "/" + category + "?amount=" + amount, {
    headers: {
      accept: "application/json",
      "user-agent": "WallWidgyNekosAdapter (https://github.com/mrcaddlr/wallhaven-to-wallwidgy-adapter)",
    },
  });
  if (!upstream.ok) {
    return json({ error: "nekos.best returned HTTP " + upstream.status + "." }, 502, corsHeaders());
  }

  const payload = await upstream.json();
  const wallpapers = (payload.results || []).filter(item => item?.url && item?.dimensions).map((item, index) => {
    const assetUrl = new URL(item.url);
    const id = encodeAssetUrl(assetUrl.toString());
    const width = Number(item.dimensions.width || 0);
    const height = Number(item.dimensions.height || 0);
    return {
      file_name: category + "-" + (index + 1) + (assetUrl.pathname.endsWith(".gif") ? ".gif" : ".png"),
      file_cache_name: id,
      file_main_name: id,
      width,
      height,
      resolution: width + "x" + height,
      orientation: width === height ? "square" : width > height ? "landscape" : "portrait",
      timestamp: new Date().toISOString(),
      category: "general",
      data: {
        source: "nekos.best",
        category,
        artist: item.artist_name || "",
        artist_url: item.artist_href || "",
        anime: item.anime_name || "",
        source_url: item.source_url || "",
      },
    };
  });

  return json(wallpapers, 200, {
    ...corsHeaders(),
    "cache-control": "private, no-store",
  });
}

function redirectNekosAsset(request, assetId, env, token) {
  if (!env.NEKOS_PRIVATE_TOKEN || token !== env.NEKOS_PRIVATE_TOKEN) {
    return json({ error: "Invalid private source token." }, 403, corsHeaders());
  }
  const target = decodeAssetUrl(assetId);
  if (!target) return json({ error: "Invalid nekos.best asset reference." }, 400, corsHeaders());
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      "cache-control": "private, no-store",
      ...corsHeaders(),
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "Method not allowed." }, 405, { allow: "GET, HEAD, OPTIONS" });
    }

    try {
      const nekosToken = nekosTokenFromPath(url.pathname);
      if (nekosToken) {
        if (url.pathname === "/nekos/" + nekosToken + "/index.json") {
          return await getNekosIndex(request, env, nekosToken);
        }
        const nekosAsset = url.pathname.match(/^\/nekos\/[A-Za-z0-9_-]{24,}\/(cache|main)\/([A-Za-z0-9_-]+)\/?$/);
        if (nekosAsset) {
          return redirectNekosAsset(request, nekosAsset[2], env, nekosToken);
        }
      }

      if (url.pathname === "/index.json") {
        return await getIndex(request, env, ctx);
      }

      const match = url.pathname.match(/^\/(cache|main)\/([a-zA-Z0-9]+)\/?$/);
      if (match) {
        const id = safeId(match[2]);
        if (!id) return json({ error: "Invalid wallpaper ID." }, 400, corsHeaders());
        return await getImage(id, match[1], env, request);
      }

      return json({
        name: "Wallhaven to WallWidgy adapter",
        status: "ok",
        index: "/index.json",
        note: "Only SFW Wallhaven results are included.",
      }, 200, corsHeaders());
    } catch (error) {
      return json({ error: error.message || "Unexpected adapter error." }, 502, corsHeaders());
    }
  },
};