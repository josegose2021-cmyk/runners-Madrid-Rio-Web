// Worker lector de la hoja «Runners Madrid Río - Datos» para la web del club.
//
// Cloudflare Worker sin dependencias: se puede pegar tal cual en el editor del
// dashboard de Cloudflare (Workers & Pages > Create > Create Worker > Edit code).
//
// Qué hace:
//   - Lee las pestañas «Resultados» y «Corredores» de la hoja pública (lector con enlace).
//   - Devuelve los registros en el formato que espera la web (1 objeto por tiempo) y la
//     lista de corredores ocultos (Oculto = Sí en «Corredores»).
//   - Cachea la respuesta 60 s en memoria y responde con CORS abierto (son datos públicos).
//
// Variables del Worker (todas opcionales):
//   SHEET_ID            por defecto la hoja «Runners Madrid Río - Datos»
//   CACHE_TTL_SECONDS   por defecto 60
//   ALLOWED_ORIGINS     "*" (por defecto) o lista separada por comas
//
// Rutas:
//   GET /                 información del Worker
//   GET /api/health       {ok:true}
//   GET /api/datos        {records:[...], hiddenRunners:[...], ...}  (lo usa la web)
//   GET /api/resultados   {records:[...], ...}
//   GET /api/ocultos      {hiddenRunners:[...], ...}

const DEFAULT_SHEET_ID = "1Yz4bLaoBl0P3KL4e_9V6oLGqvi0_w_l_K3cc9zDFB4g";
const DEFAULT_CACHE_TTL_SECONDS = 60;
const EVENT_NAMES = ["Test 5K", "Series 900m", "Series 950m", "Series 1000m", "Series 1350m"];
const MAX_WARNINGS = 80;
const FETCH_TIMEOUT_MS = 15000;

let cache = { data: null, at: 0, sheetId: "" };

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ ok: false, error: "Método no permitido" }, 405, cors);
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/") {
        return json({
          ok: true,
          name: "RMR club sheet worker",
          source: "Google Sheet «Runners Madrid Río - Datos»",
          endpoints: { health: "/api/health", datos: "/api/datos", resultados: "/api/resultados", ocultos: "/api/ocultos" },
        }, 200, cors);
      }
      if (path === "/api/health") return json({ ok: true }, 200, cors);

      if (path === "/api/datos" || path === "/api/resultados" || path === "/api/ocultos") {
        const data = await getData(env);
        if (path === "/api/resultados") {
          return json({
            ok: true, generatedAt: data.generatedAt, count: data.records.length,
            warningCount: data.warningCount, warnings: data.warnings, records: data.records,
          }, 200, cors);
        }
        if (path === "/api/ocultos") {
          return json({ ok: true, generatedAt: data.generatedAt, hiddenCount: data.hiddenRunners.length, hiddenRunners: data.hiddenRunners }, 200, cors);
        }
        return json({ ok: true, ...data }, 200, cors);
      }
      return json({ ok: false, error: "Ruta no encontrada" }, 404, cors);
    } catch (err) {
      const message = err && err.message ? err.message : "Error leyendo la hoja";
      return json({ ok: false, error: message }, 502, cors);
    }
  },
};

// ---------------------------------------------------------------------------
// Lectura y caché
// ---------------------------------------------------------------------------

async function getData(env) {
  const sheetId = String(env.SHEET_ID || DEFAULT_SHEET_ID).trim();
  const ttlSeconds = Number(env.CACHE_TTL_SECONDS ?? DEFAULT_CACHE_TTL_SECONDS);
  const ttlMs = (Number.isFinite(ttlSeconds) && ttlSeconds >= 0 ? ttlSeconds : DEFAULT_CACHE_TTL_SECONDS) * 1000;
  const now = Date.now();
  if (cache.data && cache.sheetId === sheetId && now - cache.at < ttlMs) return cache.data;

  const [resultRows, runnerRows] = await Promise.all([
    fetchTab(sheetId, "Resultados"),
    fetchTab(sheetId, "Corredores").catch(() => []),
  ]);
  const data = buildData(resultRows, runnerRows, sheetId);
  cache = { data, at: now, sheetId };
  return data;
}

async function fetchTab(sheetId, name) {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(name)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { redirect: "follow", signal: controller.signal, headers: { "user-agent": "rmr-club-sheet-worker/1.0" } });
  } catch (err) {
    throw new Error(`No se pudo conectar con Google Sheets para leer «${name}». Inténtalo de nuevo en unos segundos.`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`No se pudo leer la pestaña «${name}» (HTTP ${res.status}). Comprueba que la hoja esté compartida como «Cualquier persona con el enlace → Lector».`);
  }
  const text = (await res.text()).replace(/^\uFEFF/, "");
  return parseCSV(text);
}

// ---------------------------------------------------------------------------
// Construcción de los datos
// ---------------------------------------------------------------------------

function buildData(resultRows, runnerRows, sheetId) {
  const warnings = [];
  const warn = (tab, row, message) => { if (warnings.length < MAX_WARNINGS) warnings.push({ tab, row, message }); };

  if (!resultRows.length) throw new Error("La pestaña «Resultados» está vacía o no se puede leer.");
  const header = (resultRows[0] || []).map((x) => String(x || "").trim());
  if (header[0] !== "Temporada" || header[4] !== "Nombre" || header[5] !== "Prueba") {
    throw new Error("No se reconoce la pestaña «Resultados». ¿Tiene las columnas Temporada…Tiempo y se llama exactamente «Resultados»?");
  }

  const allowed = new Set(EVENT_NAMES);
  const records = [];
  const monthCounters = new Map();
  const seenRows = new Map(); // id base -> primera fila de la hoja

  for (let i = 1; i < resultRows.length; i++) {
    const r = resultRows[i];
    if (!r || r.every((x) => !clean(x))) continue;
    const rowNum = i + 1;
    const season = clean(r[0]);
    const quarterRaw = clean(r[1]);
    const month = clean(r[2]);
    const group = clean(r[3]);
    const runner = clean(r[4]);
    const eventRaw = clean(r[5]);
    const split = clean(r[6]);
    const timeRaw = clean(r[7]);

    if (!season || !quarterRaw || !month || !group || !runner || !eventRaw || !split || !timeRaw) {
      warn("Resultados", rowNum, "Fila incompleta: se ignora.");
      continue;
    }
    // La Media no se guarda: la web la calcula a partir de las series.
    if (/^media(?:\s+.*)?$/i.test(split)) continue;

    const quarter = normalizeQuarter(quarterRaw);
    if (!quarter) {
      warn("Resultados", rowNum, `Trimestre no válido («${quarterRaw}»): se ignora la fila.`);
      continue;
    }
    const event = normalizeEvent(eventRaw);
    if (!allowed.has(event)) {
      warn("Resultados", rowNum, `Prueba desconocida («${eventRaw}»): se ignora la fila.`);
      continue;
    }
    const seconds = parseTime(timeRaw);
    if (!seconds) {
      warn("Resultados", rowNum, `Tiempo no válido («${timeRaw}»): se ignora la fila.`);
      continue;
    }

    const monthKey = `${season}||${month.toLowerCase()}`;
    const order = (monthCounters.get(monthKey) || 0) + 1;
    monthCounters.set(monthKey, order);

    const baseId = `r_${hash(`${season}|${quarter}|${month}|${group}|${runner}|${event}|${split}|${seconds}`)}`;
    if (seenRows.has(baseId)) {
      warn("Resultados", rowNum, `Fila repetida (igual que la fila ${seenRows.get(baseId)}): se ignora.`);
      continue;
    }
    seenRows.set(baseId, rowNum);

    records.push({ id: baseId, season, quarter, month, order, runner, group, event, split, seconds });
  }

  const hiddenRunners = buildHidden(runnerRows, warn);
  const seasons = [...new Set(records.map((r) => r.season))].sort();

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    sheetId,
    season: seasons[seasons.length - 1] || "",
    seasons,
    count: records.length,
    hiddenCount: hiddenRunners.length,
    warningCount: warnings.length,
    warnings,
    records,
    hiddenRunners,
  };
}

function buildHidden(rows, warn) {
  const hidden = [];
  if (!rows.length) return hidden;
  const header = (rows[0] || []).map((x) => clean(x));
  const idxName = header.indexOf("Nombre");
  const idxGroups = header.indexOf("Grupo(s)");
  const idxHidden = header.indexOf("Oculto");
  if (idxName === -1 || idxGroups === -1 || idxHidden === -1) return hidden;
  const seen = new Set();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    const runner = clean(r[idxName]);
    const oculto = stripAccents(clean(r[idxHidden])).toLowerCase();
    if (!runner || oculto !== "si") continue;
    const groups = clean(r[idxGroups]).split(",").map((g) => g.trim()).filter(Boolean);
    for (const group of groups) {
      const runnerKey = `${runner}||${groupTitle(group)}`;
      if (seen.has(runnerKey)) continue;
      seen.add(runnerKey);
      hidden.push({ id: `hr_${hash(runnerKey)}`, runner, group, runnerKey });
    }
  }
  return hidden;
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function stripAccents(text) {
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function normalizeQuarter(raw) {
  const t = clean(raw);
  const m =
    t.match(/^(?:trimestre\s*)?([1-3])(?:[º°])?$/i) ||
    t.match(/^t([1-3])$/i) ||
    t.match(/^([1-3])(?:[º°])?\s*trimestre$/i);
  return m && m[1] ? `Trimestre ${m[1]}` : "";
}

function normalizeEvent(raw) {
  const t = clean(raw);
  if (/^series?\s*900\s*m$/i.test(t)) return "Series 900m";
  if (/^series?\s*950\s*m$/i.test(t)) return "Series 950m";
  if (/^series?\s*1000\s*m$/i.test(t)) return "Series 1000m";
  if (/^series?\s*1350\s*m$/i.test(t)) return "Series 1350m";
  if (/^(?:test\s*)?5\s*k$/i.test(t)) return "Test 5K";
  return t;
}

function parseTime(raw) {
  const t = clean(raw).replace(",", ".");
  const m = t.match(/^(\d{1,3}):([0-5]?\d)(?:\.\d+)?$/);
  if (!m) return 0;
  const seconds = Number(m[1]) * 60 + Number(m[2]);
  if (!Number.isFinite(seconds) || seconds < 30 || seconds > 7200) return 0;
  return seconds;
}

// Igual que la web: «Grupo 7 MyJ 18:30» → «Grupo 7»; «Grupo 5 6 MyJ 19:30» → «Grupo 5 6»
function groupTitle(group) {
  const t = clean(group);
  const m = t.match(/^(Grupos?\s*\d+(?:(?:\s*[-/y,&]\s*|\s+)\d+(?!\s*:))*)(?:\s*[-·]\s*|\s+)(.+)$/i);
  return m && m[1] ? clean(m[1]) : t;
}

function hash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) ^ c) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}`;
}

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field); field = "";
    } else if (c === "\n") {
      row.push(field); rows.push(row); row = []; field = "";
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function corsHeaders(request, env) {
  const allowedRaw = String(env.ALLOWED_ORIGINS || "*").trim();
  let origin = "*";
  if (allowedRaw !== "*") {
    const list = allowedRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const reqOrigin = request.headers.get("origin") || "";
    origin = list.includes(reqOrigin) ? reqOrigin : list[0] || "*";
    if (origin !== "*") {
      return {
        "access-control-allow-origin": origin,
        "vary": "Origin",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
      };
    }
  }
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=30",
      ...cors,
    },
  });
}
