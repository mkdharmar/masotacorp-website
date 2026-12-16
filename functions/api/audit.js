function normalizeUrl(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    const host = u.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.endsWith(".local") ||
      !host.includes(".")
    ) {
      return null;
    }
    return u;
  } catch {
    return null;
  }
}

function isSocialOrDirectoryUrl(urlStr) {
  return /(instagram\.com|facebook\.com|justdial\.com|indiamart\.com|sulekha\.com|linktr\.ee|youtube\.com|wa\.me|whatsapp\.com)/i.test(urlStr || "");
}

function isGoogleShareUrl(str) {
  return /^https?:\/\/(share\.google|maps\.app\.goo\.gl|goo\.gl\/maps|www\.google\.com\/maps)/i.test((str || "").trim());
}

async function resolveQueryFromGoogleLink(input) {
  let current = (input || "").trim();
  if (!isGoogleShareUrl(current)) return current;
  for (let hop = 0; hop < 4; hop++) {
    try {
      const u = new URL(current);
      const qParam = u.searchParams.get("q");
      if (qParam && !u.pathname.includes("share.google")) return qParam;
      const placeMatch = u.pathname.match(/\/maps\/place\/([^/]+)/i);
      if (placeMatch) return decodeURIComponent(placeMatch[1].replace(/\+/g, " "));

      const res = await fetchWithTimeout(
        current,
        {
          redirect: "manual",
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" }
        },
        5000
      );
      const loc = res.headers.get("location");
      if (!loc) break;
      current = new URL(loc, current).toString();
    } catch {
      break;
    }
  }
  return current;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "User-Agent": "Masota-Business-Audit-Bot/1.0 (+https://masotacorp.com/audit)",
        ...(options.headers || {})
      }
    });
  } finally {
    clearTimeout(id);
  }
}

function extractMatches(html, regex, limit = 8) {
  const set = new Set();
  let m;
  while ((m = regex.exec(html)) !== null && set.size < limit) {
    if (m[0]) set.add(m[0].trim());
  }
  return Array.from(set);
}

async function inspectGbp(apiKey, query, placeId) {
  if (!placeId && !query) {
    return { status: "skipped", message: "Enter a Business Name & City or Google Place ID to inspect Google Business Profile." };
  }
  if (!apiKey) {
    try {
      const qs = new URLSearchParams();
      if (query) qs.set("query", query);
      if (placeId) qs.set("placeId", placeId);
      const relayRes = await fetchWithTimeout(`https://masota-audit.pages.dev/api/audit?${qs.toString()}`);
      if (relayRes.ok) {
        const relayData = await relayRes.json();
        if (relayData?.gbp) return relayData.gbp;
      }
    } catch {}
    return { status: "not_configured", message: "Live Google Business Profile lookup is temporarily unavailable." };
  }

  let resolvedId = (placeId || "").trim();
  const resolvedQuery = await resolveQueryFromGoogleLink(query);
  if (!resolvedId && resolvedQuery) {
    const searchRes = await fetchWithTimeout("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress"
      },
      body: JSON.stringify({ textQuery: resolvedQuery })
    });
    if (!searchRes.ok) {
      return { status: "error", message: `Places search failed (HTTP ${searchRes.status})` };
    }
    const searchData = await searchRes.json();
    resolvedId = searchData?.places?.[0]?.id || "";
    if (!resolvedId) {
      return { status: "not_found", message: "No matching Google Business Profile found for that query." };
    }
  }

  const fieldMask = [
    "id",
    "displayName",
    "formattedAddress",
    "addressComponents",
    "location",
    "nationalPhoneNumber",
    "websiteUri",
    "rating",
    "userRatingCount",
    "primaryTypeDisplayName",
    "regularOpeningHours",
    "photos",
    "googleMapsUri",
    "reviews"
  ].join(",");

  const detailRes = await fetchWithTimeout(
    `https://places.googleapis.com/v1/places/${encodeURIComponent(resolvedId)}`,
    {
      headers: {
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": fieldMask
      }
    }
  );
  if (!detailRes.ok) {
    return { status: "error", message: `Places details failed (HTTP ${detailRes.status})` };
  }
  const p = await detailRes.json();
  const localityComp = (p.addressComponents || []).find((c) => (c.types || []).includes("locality"));
  const locality = localityComp?.longText || (p.formattedAddress || "").split(",").slice(-3, -2)[0]?.trim() || "";
  const gbpResult = {
    status: "ok",
    placeId: p.id || resolvedId,
    name: p.displayName?.text || "",
    category: p.primaryTypeDisplayName?.text || "",
    locality,
    location: p.location || null,
    address: p.formattedAddress || "",
    phone: p.nationalPhoneNumber || "",
    website: p.websiteUri || "",
    rating: p.rating ?? null,
    reviewCount: p.userRatingCount ?? 0,
    hasHours: Boolean(p.regularOpeningHours?.weekdayDescriptions?.length),
    photoCount: Array.isArray(p.photos) ? p.photos.length : 0,
    mapsUrl: p.googleMapsUri || "",
    recentReviews: (p.reviews || []).slice(0, 5).map((r) => ({
      author: r.authorAttribution?.displayName || "Customer",
      rating: r.rating || 5,
      relativeTime: r.relativePublishTimeDescription || "",
      text: r.text?.text || ""
    }))
  };

  if (gbpResult.category && (gbpResult.locality || gbpResult.location)) {
    try {
      const compQuery = `${gbpResult.category} ${gbpResult.locality}`.trim();
      const body = { textQuery: compQuery, maxResultCount: 6 };
      if (gbpResult.location?.latitude && gbpResult.location?.longitude) {
        body.locationBias = {
          circle: {
            center: { latitude: gbpResult.location.latitude, longitude: gbpResult.location.longitude },
            radius: 15000.0
          }
        };
      }
      const compRes = await fetchWithTimeout("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "places.id,places.displayName,places.rating,places.userRatingCount,places.websiteUri,places.googleMapsUri"
        },
        body: JSON.stringify(body)
      });
      if (compRes.ok) {
        const compData = await compRes.json();
        const places = compData?.places || [];
        let yourRank = null;
        const list = places.map((c, idx) => {
          const rank = idx + 1;
          const isSelf = c.id === gbpResult.placeId;
          if (isSelf) yourRank = rank;
          return {
            rank,
            name: c.displayName?.text || "",
            rating: c.rating ?? null,
            reviewCount: c.userRatingCount ?? 0,
            website: c.websiteUri || "",
            mapsUrl: c.googleMapsUri || "",
            isSelf
          };
        });
        gbpResult.competitors = { status: "ok", queryUsed: compQuery, yourRank, list };
      }
    } catch {}
  }

  return gbpResult;
}

export async function onRequest({ request, env }) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };

  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });
  }

  let rawUrl = "";
  let query = "";
  let placeId = "";

  if (request.method === "GET") {
    const reqUrl = new URL(request.url);
    rawUrl = reqUrl.searchParams.get("url") || "";
    query = reqUrl.searchParams.get("query") || "";
    placeId = reqUrl.searchParams.get("placeId") || "";
  } else {
    try {
      const body = await request.json();
      rawUrl = body.url || "";
      query = body.query || "";
      placeId = body.placeId || "";
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers });
    }
  }

  if (isGoogleShareUrl(rawUrl) && !query) {
    query = rawUrl;
    rawUrl = "";
  }

  if (!rawUrl && !query && !placeId) {
    return new Response(JSON.stringify({ error: "Enter a Business Name & City, Google Share link, Website URL, or Google Place ID." }), { status: 400, headers });
  }

  const checks = [];
  const recommendations = [];
  const socialAndContact = {
    phones: [],
    whatsapp: [],
    emails: [],
    instagram: [],
    linkedin: [],
    facebook: [],
    youtube: [],
    googleMaps: []
  };

  const addCheck = (group, label, passed, detail, rec) => {
    checks.push({ group, label, passed: Boolean(passed), detail });
    if (!passed && rec) recommendations.push(rec);
  };

  const gbp = await inspectGbp(env?.GOOGLE_PLACES_API_KEY, query, placeId);
  if (gbp.status === "ok") {
    addCheck("Google Business Profile", "GBP Profile Verified & Live", true, `${gbp.name} (${gbp.rating || "No rating"} ★, ${gbp.reviewCount} reviews)`);
    addCheck("Google Business Profile", "GBP Phone Number Set", Boolean(gbp.phone), gbp.phone || "Missing", "Add your primary business phone number to Google Business Profile.");
    addCheck("Google Business Profile", "GBP Opening Hours & Photos", gbp.hasHours && gbp.photoCount > 0, `Hours: ${gbp.hasHours ? "Yes" : "No"}, Photos: ${gbp.photoCount}`, "Ensure business hours and fresh shop/work photos are updated weekly.");

    const hasOfficialSite = Boolean(gbp.website) && !isSocialOrDirectoryUrl(gbp.website);
    addCheck(
      "Google Business Profile",
      "Official Business Website Linked",
      hasOfficialSite,
      gbp.website ? (hasOfficialSite ? gbp.website : `Social/Directory only (${gbp.website})`) : "No website linked",
      "Build a dedicated fast SEO/AEO/GEO website and link it on your Google Business Profile to rank #1 on Google Search."
    );

    if (gbp.phone) socialAndContact.phones.push(gbp.phone);
    if (gbp.mapsUrl) socialAndContact.googleMaps.push(gbp.mapsUrl);
    if (gbp.website && /instagram\.com/i.test(gbp.website)) socialAndContact.instagram.push(gbp.website);
    if (gbp.website && /facebook\.com/i.test(gbp.website)) socialAndContact.facebook.push(gbp.website);

    if (!rawUrl && hasOfficialSite) {
      rawUrl = gbp.website;
    }
  }

  const parsedUrl = normalizeUrl(rawUrl);
  let websiteSummary = null;

  if (parsedUrl) {
    const origin = parsedUrl.origin;
    const [pageRes, robotsRes, sitemapRes, llmsRes] = await Promise.allSettled([
      fetchWithTimeout(parsedUrl.toString()),
      fetchWithTimeout(`${origin}/robots.txt`),
      fetchWithTimeout(`${origin}/sitemap.xml`),
      fetchWithTimeout(`${origin}/llms.txt`)
    ]);

    const okPage = pageRes.status === "fulfilled" && pageRes.value.ok;
    const pageStatus = pageRes.status === "fulfilled" ? pageRes.value.status : 0;
    const html = okPage ? await pageRes.value.text() : "";

    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "";

    const descMatch =
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["']/i) ||
      html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["']/i);
    const description = descMatch ? descMatch[1].trim() : "";

    const hasCanonical = /<link[^>]+rel=["']canonical["']/i.test(html);
    const hasOg = /property=["']og:title["']/i.test(html) && /property=["']og:description["']/i.test(html);
    const hasTwitter = /name=["']twitter:card["']/i.test(html);
    const hasFaqSchema = /"@type"\s*:\s*["\[]?[^"\]]*FAQPage/i.test(html) || /<details\b/i.test(html);
    const hasLocalSchema = /"@type"\s*:\s*["\[]?[^"\]]*(LocalBusiness|AutoRepair|FurnitureStore|Store|TravelAgency|Organization)/i.test(html);
    const hasGeoMeta = /name=["']geo\.(region|position|placename)["']/i.test(html) || /GeoCoordinates/i.test(html);
    const hasGa4 = /G-[A-Z0-9]{6,}/i.test(html) || /googletagmanager\.com\/gtag\/js/i.test(html);
    const hasGsc = /name=["']google-site-verification["']/i.test(html);

    const hasRobots = robotsRes.status === "fulfilled" && robotsRes.value.ok;
    const hasSitemap = sitemapRes.status === "fulfilled" && sitemapRes.value.ok;
    const hasLlms = llmsRes.status === "fulfilled" && llmsRes.value.ok;

    socialAndContact.phones.push(...extractMatches(html, /tel:[+\d\s()-]{7,20}/gi));
    socialAndContact.whatsapp.push(...extractMatches(html, /https?:\/\/(wa\.me|api\.whatsapp\.com)\/[^\s"'<>]+/gi));
    socialAndContact.emails.push(...extractMatches(html, /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g).filter((e) => !e.endsWith(".png") && !e.endsWith(".jpg")));
    socialAndContact.instagram.push(...extractMatches(html, /https?:\/\/(www\.)?instagram\.com\/[^\s"'<>]+/gi));
    socialAndContact.linkedin.push(...extractMatches(html, /https?:\/\/([a-z]+\.)?linkedin\.com\/[^\s"'<>]+/gi));
    socialAndContact.facebook.push(...extractMatches(html, /https?:\/\/(www\.)?facebook\.com\/[^\s"'<>]+/gi));
    socialAndContact.youtube.push(...extractMatches(html, /https?:\/\/(www\.)?(youtube\.com|youtu\.be)\/[^\s"'<>]+/gi));
    socialAndContact.googleMaps.push(...extractMatches(html, /https?:\/\/(www\.)?(google\.com\/maps|maps\.app\.goo\.gl)[^\s"'<>]+/gi));

    addCheck("Website & SEO", "HTTPS & Live HTTP 200", okPage && parsedUrl.protocol === "https:", okPage ? `HTTP ${pageStatus}` : `Failed (${pageStatus || "Unreachable"})`, "Ensure website loads over HTTPS with HTTP 200.");
    addCheck("Website & SEO", "SEO Title Tag", title.length >= 15, title ? `${title.length} chars` : "Missing", "Add a descriptive 50–65 character <title> tag with city & service keywords.");
    addCheck("Website & SEO", "Meta Description", description.length >= 50, description ? `${description.length} chars` : "Missing", "Add a 120–160 character meta description.");
    addCheck("Website & SEO", "Canonical & Open Graph", hasCanonical && hasOg, `Canonical: ${hasCanonical ? "Yes" : "No"}, OG: ${hasOg ? "Yes" : "No"}`, "Add canonical URL, Open Graph, and Twitter Card meta tags.");
    addCheck("AEO & GEO", "AEO FAQ / Answer Content", hasFaqSchema, hasFaqSchema ? "Detected FAQPage / <details>" : "Missing", "Add FAQPage JSON-LD schema and visible FAQs for voice & AI answers.");
    addCheck("AEO & GEO", "LocalBusiness & GEO Coordinates", hasLocalSchema && hasGeoMeta, `Schema: ${hasLocalSchema ? "Yes" : "No"}, Geo: ${hasGeoMeta ? "Yes" : "No"}`, "Add LocalBusiness JSON-LD with GeoCoordinates, address, and areaServed.");
    addCheck("AEO & GEO", "robots.txt & sitemap.xml", hasRobots && hasSitemap, `robots.txt: ${hasRobots ? "200" : "No"}, sitemap.xml: ${hasSitemap ? "200" : "No"}`, "Add robots.txt and sitemap.xml and submit sitemap in Search Console.");
    addCheck("AEO & GEO", "AI Search /llms.txt (GEO)", hasLlms, hasLlms ? "HTTP 200" : "Not found", "Publish /llms.txt so ChatGPT, Gemini, and Perplexity read verified business facts.");
    addCheck("Tracking", "Google Analytics 4 (GA4)", hasGa4, hasGa4 ? "Detected" : "Not detected in HTML", "Install Google Analytics 4 (gtag.js) to track visitors, calls, and clicks.");
    addCheck("Tracking", "Search Console Meta Tag", hasGsc, hasGsc ? "Detected" : "Not in HTML (may be DNS-verified)", "Verify domain in Google Search Console and link to GA4.");
    addCheck("Channels", "Phone / WhatsApp CTA", socialAndContact.phones.length > 0 || socialAndContact.whatsapp.length > 0, `${socialAndContact.phones.length} phone, ${socialAndContact.whatsapp.length} WhatsApp`, "Add clickable tel: and WhatsApp booking links.");
    addCheck("Channels", "Social Profiles (IG / LinkedIn / FB)", socialAndContact.instagram.length + socialAndContact.linkedin.length + socialAndContact.facebook.length > 0, `IG: ${socialAndContact.instagram.length}, LI: ${socialAndContact.linkedin.length}, FB: ${socialAndContact.facebook.length}`, "Link verified Instagram, LinkedIn, and Facebook profiles.");

    websiteSummary = {
      url: parsedUrl.toString(),
      httpStatus: pageStatus,
      title,
      description,
      hasCanonical,
      hasOg,
      hasTwitter,
      hasRobots,
      hasSitemap,
      hasLlms
    };
  } else if (gbp.status === "ok") {
    addCheck("Website & SEO", "Dedicated Business Website", false, "Not built yet", "Launch a fast Cloudflare website with Local SEO, AEO (FAQ), GEO (llms.txt), GA4, and Search Console.");
    addCheck("Tracking", "Google Analytics 4 & Search Console", false, "Requires business website", "Connect GA4 and Search Console once your website is live.");
  }

  for (const k of Object.keys(socialAndContact)) {
    socialAndContact[k] = Array.from(new Set(socialAndContact[k]));
  }

  const total = checks.length;
  const passed = checks.filter((c) => c.passed).length;
  const score = total > 0 ? Math.round((passed / total) * 100) : 0;

  return new Response(
    JSON.stringify({
      auditedAt: new Date().toISOString(),
      score,
      passed,
      total,
      websiteSummary,
      checks,
      socialAndContact,
      gbp,
      recommendations
    }),
    { status: 200, headers }
  );
}
