// Worker de análisis con IA para la web del club Runners Madrid Río.
//
// Cloudflare Worker sin dependencias: se puede pegar tal cual en el editor del
// dashboard de Cloudflare (Workers & Pages > Create > Create Worker > Edit code).
//
// Qué hace:
//   - Lee la hoja «Runners Madrid Río - Datos» (pestañas Resultados y Corredores).
//   - Calcula de forma determinista las estadísticas de un corredor o de una prueba.
//   - Envía solo esas estadísticas a Gemini (la clave nunca sale del Worker) y
//     devuelve el texto generado en español.
//   - Cachea cada análisis 12 h en memoria (la clave de caché incluye los datos,
//     así que si cambia la hoja se regenera) y limita peticiones por IP.
//
// Variables y secretos del Worker:
//   GEMINI_API_KEY       (obligatorio, secreto)  clave de Google AI Studio
//   GEMINI_MODEL         (opcional)              por defecto "gemini-helium"
//   SHEET_ID             (opcional)              hoja del club
//   CACHE_TTL_SECONDS    (opcional)              caché de la hoja, 60 s
//   ALLOWED_ORIGINS      (opcional)              "*" por defecto, o lista separada por comas
//
// Rutas:
//   GET  /                 información del Worker
//   GET  /api/health       {ok:true}
//   GET  /api/opciones     {season, tests:[...], runners:[...]}  (para los desplegables de ia.html)
//   POST /api/corredor     {runner, group}                  -> análisis individual
//   POST /api/test         {month, event, tipo}             -> tipo: "cronica" | "informe"
//                          devuelve {ok:true, text, cached, meta}

const DEFAULT_SHEET_ID = "1Yz4bLaoBl0P3KL4e_9V6oLGqvi0_w_l_K3cc9zDFB4g";
const DEFAULT_CACHE_TTL_SECONDS = 60;
const DEFAULT_GEMINI_MODEL = "gemini-helium";
const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const GEMINI_TIMEOUT_MS = 55000;
const FETCH_TIMEOUT_MS = 15000;
const MAX_BODY_LENGTH = 8192;
const MAX_PROMPT_LENGTH = 24000;
const AI_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const AI_CACHE_MAX = 200;
const IP_RATE_LIMIT = 10;
const IP_RATE_WINDOW_MS = 60 * 1000;
const PROMPT_VERSION = "club-ia-v1";

const EVENT_NAMES = ["Test 5K", "Series 900m", "Series 950m", "Series 1000m", "Series 1350m"];
const EVENT_ORDER = { "Test 5K": 1, "Series 900m": 2, "Series 950m": 3, "Series 1000m": 4, "Series 1350m": 5 };
const DISTANCES = { "Test 5K": 5000, "Series 900m": 900, "Series 950m": 950, "Series 1000m": 1000, "Series 1350m": 1350 };
// Mismo orden de meses que usa la web (curso escolar: octubre -> septiembre).
const MONTH_ORDER = ["octubre", "noviembre", "diciembre", "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre"];

let sheetCache = { data: null, at: 0, sheetId: "" };
const aiCache = new Map();
const ipHits = new Map();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400",
        },
      });
    }

    try {
      if (request.method === "GET" || request.method === "HEAD") {
        if (path === "/") {
          return json({
            ok: true,
            service: "rmr-club-ia",
            descripcion: "Análisis con IA de Runners Madrid Río (datos de Google Sheets + Gemini)",
            endpoints: {
              health: "GET /api/health",
              opciones: "GET /api/opciones",
              corredor: "POST /api/corredor {runner, group}",
              test: "POST /api/test {month, event, tipo: 'cronica' | 'informe'}",
            },
          }, 200, cors);
        }
        if (path === "/api/health") return json({ ok: true }, 200, cors);
        if (path === "/api/opciones") {
          const data = await getSheetData(env);
          return json(buildOptions(data), 200, { ...cors, "cache-control": "public, max-age=60" });
        }
        return json({ ok: false, error: "Ruta no encontrada." }, 404, cors);
      }

      if (request.method !== "POST") {
        return json({ ok: false, error: "Método no permitido." }, 405, cors);
      }
      if (path !== "/api/corredor" && path !== "/api/test") {
        return json({ ok: false, error: "Ruta no encontrada." }, 404, cors);
      }

      const ip = getClientIp(request);
      const decision = checkRateLimit(ip);
      if (!decision.allowed) {
        return json(
          { ok: false, error: "Has hecho demasiadas peticiones de IA en poco tiempo. Espera unos segundos e inténtalo de nuevo." },
          429,
          { ...cors, "retry-after": String(decision.retryAfterSeconds) },
        );
      }

      const raw = await request.text();
      if (raw.length > MAX_BODY_LENGTH) {
        return json({ ok: false, error: "La petición es demasiado grande." }, 413, cors);
      }
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return json({ ok: false, error: "Cuerpo JSON inválido." }, 400, cors);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ ok: false, error: "Cuerpo JSON inválido." }, 400, cors);
      }

      const data = await getSheetData(env);
      const facts = path === "/api/corredor" ? buildRunnerFacts(data, body) : buildTestFacts(data, body);

      const cacheKey = `${path}:${hash(JSON.stringify(facts))}:${PROMPT_VERSION}`;
      const cachedText = readAiCache(cacheKey);
      if (cachedText) {
        return json({ ok: true, cached: true, text: cachedText, meta: facts.meta }, 200, cors);
      }

      const prompt = buildPrompt(path, facts);
      if (prompt.length > MAX_PROMPT_LENGTH) {
        return json({ ok: false, error: "Los datos de este análisis son demasiado extensos." }, 413, cors);
      }

      const generated = await callGemini(prompt, env);
      if (generated.status !== 200) {
        return json({ ok: false, error: generated.body.error }, generated.status, cors);
      }
      writeAiCache(cacheKey, generated.body.text);
      return json({ ok: true, cached: false, text: generated.body.text, meta: facts.meta }, 200, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ ok: false, error: err.message }, err.status, cors);
      }
      console.error("rmr-club-ia error:", err && err.message ? err.message : err);
      const message = err && err.message ? err.message : "No se pudo completar el análisis.";
      return json({ ok: false, error: message }, 502, cors);
    }
  },
};

// ---------------------------------------------------------------------------
// Lectura de la hoja (misma lógica que club-sheet-worker.js)
// ---------------------------------------------------------------------------

async function getSheetData(env) {
  const sheetId = String(env.SHEET_ID || DEFAULT_SHEET_ID).trim();
  const ttlSeconds = Number(env.CACHE_TTL_SECONDS ?? DEFAULT_CACHE_TTL_SECONDS);
  const ttlMs = (Number.isFinite(ttlSeconds) && ttlSeconds >= 0 ? ttlSeconds : DEFAULT_CACHE_TTL_SECONDS) * 1000;
  const now = Date.now();
  if (sheetCache.data && sheetCache.sheetId === sheetId && now - sheetCache.at < ttlMs) return sheetCache.data;

  const [resultRows, runnerRows] = await Promise.all([
    fetchTab(sheetId, "Resultados"),
    fetchTab(sheetId, "Corredores").catch(() => []),
  ]);
  const data = buildSheetData(resultRows, runnerRows, sheetId);
  sheetCache = { data, at: now, sheetId };
  return data;
}

async function fetchTab(sheetId, name) {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(name)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { redirect: "follow", signal: controller.signal, headers: { "user-agent": "rmr-club-ia/1.0" } });
  } catch {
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

function buildSheetData(resultRows, runnerRows, sheetId) {
  if (!resultRows.length) throw new Error("La pestaña «Resultados» está vacía o no se puede leer.");
  const header = (resultRows[0] || []).map((x) => String(x || "").trim());
  if (header[0] !== "Temporada" || header[4] !== "Nombre" || header[5] !== "Prueba") {
    throw new Error("No se reconoce la pestaña «Resultados». ¿Tiene las columnas Temporada…Tiempo y se llama exactamente «Resultados»?");
  }

  const allowed = new Set(EVENT_NAMES);
  const records = [];
  const seen = new Set();
  for (let i = 1; i < resultRows.length; i++) {
    const r = resultRows[i];
    if (!r || r.every((x) => !clean(x))) continue;
    const season = clean(r[0]);
    const quarterRaw = clean(r[1]);
    const month = clean(r[2]);
    const group = clean(r[3]);
    const runner = clean(r[4]);
    const eventRaw = clean(r[5]);
    const split = clean(r[6]);
    const timeRaw = clean(r[7]);
    if (!season || !quarterRaw || !month || !group || !runner || !eventRaw || !split || !timeRaw) continue;
    if (/^media(?:\s+.*)?$/i.test(split)) continue;
    if (!normalizeQuarter(quarterRaw)) continue;
    const event = normalizeEvent(eventRaw);
    if (!allowed.has(event)) continue;
    const seconds = parseTime(timeRaw);
    if (!seconds) continue;
    const id = `${season}|${quarterRaw}|${month}|${group}|${runner}|${event}|${split}|${seconds}`;
    if (seen.has(id)) continue;
    seen.add(id);
    records.push({ id, season, month, order: 0, runner, group, event, split, seconds });
  }

  const { hiddenRunners, roster } = parseRunners(runnerRows);
  const hiddenKeys = new Set(hiddenRunners.map((h) => h.runnerKey));
  const visible = records.filter((r) => !hiddenKeys.has(runnerKeyOf(r.runner, r.group)));
  const seasons = [...new Set(visible.map((r) => r.season))].sort();

  return {
    sheetId,
    season: seasons[seasons.length - 1] || "",
    seasons,
    visible,
    hiddenKeys,
    roster,
    hiddenRunners,
  };
}

function parseRunners(rows) {
  const hiddenRunners = [];
  const roster = [];
  if (!rows.length) return { hiddenRunners, roster };
  const header = (rows[0] || []).map((x) => clean(x));
  const idxName = header.indexOf("Nombre");
  const idxGroups = header.indexOf("Grupo(s)");
  const idxHidden = header.indexOf("Oculto");
  if (idxName === -1 || idxGroups === -1 || idxHidden === -1) return { hiddenRunners, roster };
  const seenHidden = new Set();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    const runner = clean(r[idxName]);
    if (!runner) continue;
    const groups = clean(r[idxGroups]).split(",").map((g) => g.trim()).filter(Boolean);
    const oculto = stripAccents(clean(r[idxHidden])).toLowerCase() === "si";
    if (oculto) {
      for (const group of groups) {
        const runnerKey = runnerKeyOf(runner, group);
        if (seenHidden.has(runnerKey)) continue;
        seenHidden.add(runnerKey);
        hiddenRunners.push({ id: `hr_${hash(runnerKey)}`, runner, group, runnerKey });
      }
    } else {
      roster.push({ nombre: runner, grupos: groups.map((g) => groupTitle(g)) });
    }
  }
  return { hiddenRunners, roster };
}

// ---------------------------------------------------------------------------
// Opciones para los desplegables de la página de análisis
// ---------------------------------------------------------------------------

function buildOptions(data) {
  const visible = data.visible;
  const tests = listTests(visible)
    .map((t) => {
      const res = computeTestResults(visible, t.month, t.event);
      return {
        month: t.month,
        event: t.event,
        label: testLabel(t),
        participantes: res ? res.results.length : 0,
        tipo: t.event === "Test 5K" ? "5k" : "series",
      };
    })
    .filter((t) => t.participantes > 0);

  const seen = new Set();
  const runners = [];
  for (const r of visible) {
    const key = runnerKeyOf(r.runner, r.group);
    if (seen.has(key)) continue;
    seen.add(key);
    runners.push({ runner: r.runner, group: r.group, groupLabel: groupTitle(r.group) });
  }
  runners.sort(
    (a, b) =>
      a.runner.localeCompare(b.runner, "es") ||
      a.groupLabel.localeCompare(b.groupLabel, "es", { numeric: true }),
  );

  return { ok: true, season: data.season, tests, runners };
}

// ---------------------------------------------------------------------------
// Estadísticas: corredor
// ---------------------------------------------------------------------------

function buildRunnerFacts(data, body) {
  const runner = clean(body.runner);
  const group = clean(body.group);
  if (!runner || !group) throw new HttpError(400, "Indica el corredor y su grupo.");
  if (runner.length > 80 || group.length > 100) throw new HttpError(400, "Nombre de corredor o grupo demasiado largo.");
  if (data.hiddenKeys.has(runnerKeyOf(runner, group))) {
    throw new HttpError(404, "Ese corredor no está disponible en la web.");
  }
  const visible = data.visible;
  const mine = visible.filter((r) => r.runner === runner && r.group === group);
  if (!mine.length) throw new HttpError(404, "No hay registros para ese corredor en la temporada.");

  const label = groupTitle(group);
  const tests = listTests(visible);
  const pruebas = [];
  const usedKeys = new Set();

  for (const t of tests) {
    const rows = mine.filter((r) => r.month === t.month && r.event === t.event);
    if (!rows.length) continue;
    const dist = DISTANCES[t.event];
    const testResults = computeTestResults(visible, t.month, t.event);
    const groupResults = testResults ? testResults.results.filter((r) => r.groupTitle === label) : [];
    const groupAvgPace = groupResults.length ? mean(groupResults.map((r) => r.pace)) : null;

    const item = { prueba: testLabel(t) };
    let pace = null;
    let eq5k = null;

    if (t.event === "Test 5K") {
      const fives = rows.filter((r) => /^5\s*k$/i.test(r.split.trim())).sort((a, b) => a.seconds - b.seconds);
      if (!fives.length) continue;
      const best = fives[0];
      const partial = rows.filter((r) => /^2[.,]5\s*k$/i.test(r.split.trim())).sort((a, b) => a.seconds - b.seconds)[0];
      pace = (best.seconds * 1000) / dist;
      eq5k = pace;
      item.tipo = "Test 5K";
      item.distanciaMetros = dist;
      item.mejorTiempo5K = fmtTime(best.seconds);
      item.ritmo = fmtPace(pace);
      item.ritmoEquivalente5K = fmtPace(eq5k);
      if (partial) item.parcial2_5K = fmtTime(partial.seconds);
    } else {
      const meanSeconds = mean(rows.map((r) => r.seconds));
      const bestSeconds = Math.min(...rows.map((r) => r.seconds));
      pace = (meanSeconds * 1000) / dist;
      eq5k = eq5kPace(meanSeconds, t.event);
      item.tipo = "Series";
      item.distanciaMetros = dist;
      item.tiempoMedio = fmtTime(meanSeconds);
      item.mejorSerie = fmtTime(bestSeconds);
      item.ritmo = fmtPace(pace);
      item.ritmoEquivalente5K = fmtPace(eq5k);
      item.series = rows
        .slice()
        .sort((a, b) => splitOrder(a.split) - splitOrder(b.split))
        .map((r) => ({ serie: r.split, tiempo: fmtTime(r.seconds) }));
    }

    if (groupAvgPace !== null) {
      item.mediaGrupo = { ritmoMedio: fmtPace(groupAvgPace), deltaRitmoSegundosKm: round1(pace - groupAvgPace) };
    }
    usedKeys.add(`${t.month}|${t.event}`);
    pruebas.push({ item, pace, eq5k, key: `${t.month}|${t.event}` });
  }

  if (!pruebas.length) throw new HttpError(404, "No hay marcas válidas para ese corredor.");

  const first = pruebas[0];
  const last = pruebas[pruebas.length - 1];
  const best = pruebas.slice().sort((a, b) => a.eq5k - b.eq5k)[0];
  const missing = tests.filter((t) => !usedKeys.has(`${t.month}|${t.event}`)).map((t) => testLabel(t));

  return {
    nota: "Las variaciones se miden sobre el ritmo equivalente 5K (estimación de Riegel a partir de la distancia de cada prueba) para poder comparar pruebas de distinta distancia; un valor negativo indica mejora (menos segundos por kilómetro). Las series se resumen por la media de sus series y el Test 5K por el mejor 5K, igual que en la web.",
    meta: {
      tipo: "corredor",
      titulo: runner,
      subtitulo: label,
      pruebas: pruebas.length,
    },
    corredor: {
      nombre: runner,
      grupo: label,
      temporada: data.season,
      pruebasDisponiblesTemporada: tests.length,
      pruebasRealizadas: pruebas.length,
      pruebasNoRealizadas: missing,
    },
    resumen: {
      mejorRitmoEquivalente5K: { prueba: best.item.prueba, ritmoEquivalente5K: best.item.ritmoEquivalente5K },
      evolucionPrimeraAUltima:
        pruebas.length >= 2
          ? {
              desde: first.item.prueba,
              hasta: last.item.prueba,
              metrica: "Variación del ritmo equivalente 5K en segundos por km (negativo = mejora)",
              variacionRitmoEquivalente5KSegundosKm: round1(last.eq5k - first.eq5k),
            }
          : null,
    },
    pruebas: pruebas.map((p) => ({
      ...p.item,
      esMejorRitmoEquivalente5K: p.key === best.key,
    })),
  };
}

// ---------------------------------------------------------------------------
// Estadísticas: prueba (crónica e informe)
// ---------------------------------------------------------------------------

function buildTestFacts(data, body) {
  const monthRaw = clean(body.month);
  const eventRaw = normalizeEvent(clean(body.event));
  const tipo = body.tipo === "informe" ? "informe" : body.tipo === "cronica" ? "cronica" : "";
  if (!monthRaw || !EVENT_NAMES.includes(eventRaw) || !tipo) {
    throw new HttpError(400, "Indica mes, prueba válida y tipo ('cronica' o 'informe').");
  }

  const visible = data.visible;
  const tests = listTests(visible);
  const current = tests.find((t) => t.month.toLowerCase() === monthRaw.toLowerCase() && t.event === eventRaw);
  if (!current) throw new HttpError(404, "No hay datos para esa prueba.");

  const curResults = computeTestResults(visible, current.month, current.event);
  if (!curResults || !curResults.results.length) throw new HttpError(404, "No hay marcas válidas para esa prueba.");

  const dist = curResults.dist;
  const results = curResults.results;
  const sorted = results.slice().sort((a, b) => a.pace - b.pace);
  const avgPace = mean(results.map((r) => r.pace));
  const avgTime = mean(results.map((r) => r.seconds));
  const avgEq5k = mean(results.map((r) => r.eq5k));

  const top5 = sorted.slice(0, 5).map((r, i) => ({
    puesto: i + 1,
    nombre: r.runner,
    grupo: r.groupTitle,
    tiempo: fmtTime(r.seconds),
    ritmo: fmtPace(r.pace),
    ritmoEquivalente5K: fmtPace(r.eq5k),
  }));

  const groupMap = new Map();
  for (const r of results) {
    if (!groupMap.has(r.groupTitle)) groupMap.set(r.groupTitle, []);
    groupMap.get(r.groupTitle).push(r);
  }
  const porGrupo = [...groupMap.entries()]
    .map(([grupo, list]) => ({
      grupo,
      participantes: list.length,
      tiempoMedio: fmtTime(mean(list.map((r) => r.seconds))),
      ritmoMedio: fmtPace(mean(list.map((r) => r.pace))),
    }))
    .sort((a, b) => timeToSeconds(a.ritmoMedio) - timeToSeconds(b.ritmoMedio));

  // Prueba anterior comparable dentro de la temporada: la última del mismo tipo
  // (Test 5K con Test 5K; series con series). Así no se compara un 5K con unas series.
  const currentIs5K = current.event === "Test 5K";
  let prevTest = null;
  for (let i = tests.length - 1; i >= 0; i--) {
    const t = tests[i];
    if (monthOrder(t.month) > monthOrder(current.month)) continue;
    if (t.key === current.key) continue;
    if ((t.event === "Test 5K") !== currentIs5K) continue;
    // dentro de un mismo mes solo vale una prueba anterior en el orden de eventos
    if (t.month === current.month && (EVENT_ORDER[t.event] ?? 99) >= (EVENT_ORDER[current.event] ?? 99)) continue;
    prevTest = t;
    break;
  }
  const prevResults = prevTest ? computeTestResults(visible, prevTest.month, prevTest.event) : null;

  let pruebaAnterior = null;
  let progreso = null;
  if (prevTest && prevResults && prevResults.results.length) {
    const prevAvgPace = mean(prevResults.results.map((r) => r.pace));
    const prevAvgEq5k = mean(prevResults.results.map((r) => r.eq5k));
    pruebaAnterior = {
      prueba: testLabel(prevTest),
      participantes: prevResults.results.length,
      ritmoMedio: fmtPace(prevAvgPace),
      ritmoEquivalente5KMedio: fmtPace(prevAvgEq5k),
    };
    const shared = [];
    for (const r of results) {
      const p = prevResults.byKey.get(r.key);
      if (!p) continue;
      shared.push({
        nombre: r.runner,
        grupo: r.groupTitle,
        ritmoEquivalente5KAnterior: fmtPace(p.eq5k),
        ritmoEquivalente5KActual: fmtPace(r.eq5k),
        variacionRitmoEquivalente5KSegundosKm: round1(r.eq5k - p.eq5k),
      });
    }
    const mejoran = shared
      .filter((s) => s.variacionRitmoEquivalente5KSegundosKm < -0.5)
      .sort((a, b) => a.variacionRitmoEquivalente5KSegundosKm - b.variacionRitmoEquivalente5KSegundosKm);
    const empeoran = shared
      .filter((s) => s.variacionRitmoEquivalente5KSegundosKm > 0.5)
      .sort((a, b) => b.variacionRitmoEquivalente5KSegundosKm - a.variacionRitmoEquivalente5KSegundosKm);
    progreso = {
      metrica: "Variación del ritmo equivalente 5K en segundos por km (negativo = mejora)",
      corredoresComparables: shared.length,
      nuevosEnEstaPrueba: results.length - shared.length,
      cuantosMejoran: mejoran.length,
      cuantosEmpeoran: empeoran.length,
      cuantosSinCambioRelevante: shared.length - mejoran.length - empeoran.length,
      variacionMediaRitmoEquivalente5KSegundosKm: round1(avgEq5k - prevAvgEq5k),
      mayoresMejoras: mejoran.slice(0, 4),
      mayoresRetrocesos: empeoran.slice(0, 3),
    };
  }

  const prueba = { mes: current.month, prueba: current.event, distanciaMetros: dist, temporada: data.season };
  const facts = {
    nota: "Las variaciones de progreso se miden sobre el ritmo equivalente 5K (estimación de Riegel a partir de la distancia de cada prueba) para poder comparar pruebas de distinta distancia; un valor negativo indica mejora (menos segundos por kilómetro). Las series de cada corredor se resumen por la media de sus series (igual que en la web); en Test 5K se usa su mejor 5K.",
    meta: {
      tipo,
      titulo: `${current.month} · ${current.event}`,
      subtitulo: tipo === "informe" ? "Informe para el entrenador" : "Crónica para compartir",
      participantes: results.length,
    },
    prueba,
    participantes: results.length,
    mediaPrueba: {
      tiempoMedio: fmtTime(avgTime),
      ritmoMedio: fmtPace(avgPace),
      ritmoEquivalente5KMedio: fmtPace(avgEq5k),
    },
    top5,
    porGrupo,
    pruebaAnterior,
    progresoVsPruebaAnterior: progreso,
  };

  if (tipo === "informe") {
    const participantNames = new Set(results.map((r) => r.runner));
    const missing = data.roster.filter((r) => !participantNames.has(r.nombre));
    facts.ausentes = {
      total: missing.length,
      muestra: missing.slice(0, 12).map((r) => `${r.nombre}${r.grupos.length ? ` (${r.grupos.join(", ")})` : ""}`),
    };
  } else if (facts.progresoVsPruebaAnterior) {
    // En la crónica no hace falta el detalle de quienes bajan
    delete facts.progresoVsPruebaAnterior.mayoresRetrocesos;
  }

  return facts;
}

function computeTestResults(records, month, event) {
  const dist = DISTANCES[event];
  if (!dist) return null;
  const sel = records.filter((r) => r.month === month && r.event === event);
  if (!sel.length) return null;
  const byRunner = new Map();
  for (const r of sel) {
    const key = runnerKeyOf(r.runner, r.group);
    if (!byRunner.has(key)) byRunner.set(key, { key, runner: r.runner, group: r.group, raw: [] });
    byRunner.get(key).raw.push(r);
  }
  const results = [];
  for (const p of byRunner.values()) {
    let result;
    if (event === "Test 5K") {
      const fives = p.raw.filter((r) => /^5\s*k$/i.test(r.split.trim())).sort((a, b) => a.seconds - b.seconds);
      if (!fives.length) continue;
      const best = fives[0];
      result = { seconds: best.seconds, pace: (best.seconds * 1000) / dist, rows: fives.length };
    } else {
      const meanSeconds = mean(p.raw.map((r) => r.seconds));
      result = {
        seconds: meanSeconds,
        pace: (meanSeconds * 1000) / dist,
        rows: p.raw.length,
        bestSeconds: Math.min(...p.raw.map((r) => r.seconds)),
      };
    }
    results.push({
      key: p.key,
      runner: p.runner,
      group: p.group,
      groupTitle: groupTitle(p.group),
      ...result,
      eq5k: eq5kPace(result.seconds, event),
    });
  }
  if (!results.length) return null;
  return { month, event, dist, results, byKey: new Map(results.map((r) => [r.key, r])) };
}

function listTests(records) {
  const map = new Map();
  for (const r of records) {
    const key = `${r.month}|${r.event}`;
    if (!map.has(key)) map.set(key, { key, month: r.month, event: r.event });
  }
  return [...map.values()].sort(
    (a, b) => monthOrder(a.month) - monthOrder(b.month) || (EVENT_ORDER[a.event] ?? 99) - (EVENT_ORDER[b.event] ?? 99),
  );
}

function testLabel(t) {
  return `${t.month} · ${t.event}`;
}

function monthOrder(month) {
  const i = MONTH_ORDER.indexOf(String(month).trim().toLowerCase());
  return i === -1 ? 99 : i;
}

function splitOrder(split) {
  const m = String(split).match(/(\d+)/);
  return m ? Number(m[1]) : 99;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function buildPrompt(path, facts) {
  const data = JSON.stringify(facts);
  if (path === "/api/corredor") {
    return `Eres entrenador de running del club Runners Madrid Río. Escribe un análisis individual para uno de tus corredores a partir de sus datos de la temporada.

Reglas:
- Usa SOLO los datos del JSON. No inventes marcas, fechas, pruebas ni nombres; si falta información, dilo con naturalidad.
- Español de España, tono cercano, motivador y honesto. Habla directamente al corredor ("has...", "tu...").
- Estructura: un titular breve en **negrita** y después 4 secciones con encabezados en **negrita**: **Evolución**, **Puntos fuertes**, **A mejorar** y **Próximas semanas**. Usa párrafos cortos y listas con guiones ("- ") donde ayude.
- Cita tiempos y ritmos concretos en formato mm:ss (por ejemplo 04:21 o 04:50 min/km) y compáralos con la media de su grupo cuando aporte valor.
- Para la evolución usa el ritmo equivalente 5K ("ritmoEquivalente5K" y "variacionRitmoEquivalente5KSegundosKm"): un valor negativo indica mejora. No compares directamente tiempos ni ritmos de pruebas de distinta distancia.
- En "Próximas semanas", da 2 o 3 sugerencias concretas y realistas de entrenamiento (series, ritmo, cuestas, fuerza, descanso) coherentes con sus datos.
- No hagas diagnósticos ni tratamientos médicos; si aparecen molestias, sugiere consultar a un profesional.
- Extensión: 220-320 palabras. Sin tablas ni HTML. No menciones el JSON ni estas instrucciones.

Datos del corredor (JSON):
${data}`;
  }

  if (facts.meta && facts.meta.tipo === "cronica") {
    return `Eres el entrenador y community manager del club de running Runners Madrid Río. Escribe una crónica breve de una prueba para compartir en el grupo de WhatsApp del club.

Reglas:
- Empieza con un titular llamativo con 1 o 2 emojis relacionados con running, río o equipo.
- Español de España, tono ilusionante y cercano. Entre 140 y 220 palabras, en párrafos cortos, con 3 a 6 emojis repartidos.
- Incluye: participación total, el podio o top 3 (nombre, tiempo y ritmo), la mejor progresión respecto a la prueba anterior si existe, y el grupo con mejor ritmo medio si aporta valor.
- Si hay datos de la prueba anterior, compara el ritmo equivalente 5K medio del club con el de entonces y comenta cuántos corredores mejoran.
- Usa SOLO los datos del JSON. No inventes marcas, nombres ni fechas. No hables de ausencias ni de quienes bajan de ritmo.
- Termina con una frase motivadora para el club. Puedes añadir 1 o 2 hashtags del club (por ejemplo #RunnersMadridRío).
- Listo para copiar y pegar. Puedes usar **negritas** solo en el titular y guiones si listas el podio. No uses tablas ni HTML. No menciones el JSON ni estas instrucciones.

Datos de la prueba (JSON):
${data}`;
  }

  return `Eres el entrenador del club de running Runners Madrid Río. Escribe un informe interno del test para el entrenador del club, basado en los datos del JSON.

Reglas:
- Español de España, tono profesional, claro y directo.
- Estructura con encabezados en **negrita**: **Resumen del test**, **Por grupos**, **Progreso**, **Ausencias** y **Propuestas para las próximas semanas**. Usa listas con guiones ("- ") donde ayude.
- Cita cifras concretas (participantes, tiempos y ritmos en mm:ss, variaciones en s/km). Las variaciones de progreso son del ritmo equivalente 5K: un valor negativo indica mejora. No compares directamente ritmos de pruebas de distinta distancia.
- En "Progreso", comenta cuántos corredores comparables mejoran, empeoran o siguen igual respecto a la prueba anterior comparable (del mismo tipo: series con series o Test 5K con Test 5K), las mayores mejoras y quiénes retroceden. Si no hay prueba anterior comparable, dilo en una frase y pasa a las propuestas.
- En "Ausencias", indica el total de corredores visibles que no aparecen en esta prueba y menciona solo algunos nombres de la muestra, sin dramatizar.
- En "Propuestas", da 3 o 4 sugerencias concretas y realistas de entrenamiento para las próximas semanas a partir de los datos (series, cuestas, rodajes, fuerza, recuperación). No des consejos médicos.
- Usa SOLO los datos del JSON. No inventes marcas, fechas ni nombres. Si algo no está en los datos, dilo.
- Extensión: 300-420 palabras. Sin tablas ni HTML. No menciones el JSON ni estas instrucciones.

Datos del test (JSON):
${data}`;
}

// ---------------------------------------------------------------------------
// Gemini (misma API que el Coach IA del Planificador)
// ---------------------------------------------------------------------------

function extractInteractionText(data) {
  if (!data || typeof data !== "object") return "";
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
  const steps = Array.isArray(data.steps) ? data.steps : [];
  let text = "";
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    if (step.type === "user_input") {
      text = "";
      continue;
    }
    if (step.type !== "model_output" || !Array.isArray(step.content)) continue;
    for (const item of step.content) {
      if (item && item.type === "text" && typeof item.text === "string") text += item.text;
    }
  }
  return text.trim();
}

function buildAbortSignal() {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(GEMINI_TIMEOUT_MS);
  }
  return undefined;
}

async function callGemini(prompt, env) {
  const apiKey = typeof env.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : "";
  if (!apiKey) {
    return {
      status: 500,
      body: {
        error:
          "El análisis con IA requiere configurar GEMINI_API_KEY en las variables y secretos del Worker (Cloudflare → Worker → Settings → Variables and Secrets).",
      },
    };
  }
  const configuredModel = typeof env.GEMINI_MODEL === "string" ? env.GEMINI_MODEL.trim() : "";
  const model = configuredModel || DEFAULT_GEMINI_MODEL;

  let response;
  try {
    response = await fetch(GEMINI_INTERACTIONS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-goog-api-key": apiKey,
        "User-Agent": "aistudio-build",
      },
      body: JSON.stringify({ model, input: prompt, store: false }),
      signal: buildAbortSignal(),
    });
  } catch (err) {
    const aborted = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    console.error("rmr-club-ia Gemini connection error:", err instanceof Error ? err.message : err);
    return {
      status: aborted ? 504 : 502,
      body: {
        error: aborted
          ? "Gemini tardó demasiado en responder. Inténtalo de nuevo en unos segundos."
          : "No se pudo conectar con el servicio de Gemini. Inténtalo de nuevo en unos segundos.",
      },
    };
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const apiError = data && typeof data === "object" ? data.error : null;
    const apiStatus = apiError && typeof apiError === "object" ? String(apiError.status ?? "") : "";
    const apiMessage = apiError && typeof apiError === "object" ? String(apiError.message ?? "") : "";
    const haystack = `${apiStatus} ${apiMessage}`;

    if (response.status === 429 || /RESOURCE_EXHAUSTED/i.test(haystack)) {
      return {
        status: 429,
        body: { error: "Se alcanzó el límite temporal de Gemini. Espera unos segundos e inténtalo de nuevo." },
      };
    }
    if (
      response.status === 401 ||
      response.status === 403 ||
      /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|API key not valid/i.test(haystack)
    ) {
      return {
        status: 403,
        body: {
          error:
            "La clave de Gemini del Worker no es válida o no tiene permisos. Revisa el secreto GEMINI_API_KEY del Worker.",
        },
      };
    }
    if (response.status === 404 || /NOT_FOUND|not found/i.test(haystack)) {
      console.error("rmr-club-ia Gemini model not found:", model, response.status);
      return {
        status: 502,
        body: {
          error:
            "El modelo de Gemini configurado no está disponible para tu clave. Prueba otro valor en la variable GEMINI_MODEL del Worker.",
        },
      };
    }
    if (response.status === 400) {
      console.error("rmr-club-ia Gemini bad request:", apiStatus, apiMessage.slice(0, 300));
      return {
        status: 400,
        body: { error: "Gemini rechazó la solicitud. Revisa la variable GEMINI_MODEL del Worker." },
      };
    }
    console.error("rmr-club-ia Gemini error:", response.status, apiMessage.slice(0, 300));
    return { status: 502, body: { error: "No se pudo generar el análisis con IA." } };
  }

  const text = extractInteractionText(data);
  if (!text) {
    console.error("rmr-club-ia Gemini empty response:", JSON.stringify(data).slice(0, 300));
    return { status: 502, body: { error: "El modelo no devolvió texto en la respuesta. Inténtalo de nuevo." } };
  }
  return { status: 200, body: { text } };
}

// ---------------------------------------------------------------------------
// Caché de análisis, límite por IP y utilidades
// ---------------------------------------------------------------------------

function readAiCache(key) {
  const hit = aiCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    aiCache.delete(key);
    return null;
  }
  return hit.text;
}

function writeAiCache(key, text) {
  if (aiCache.size >= AI_CACHE_MAX) {
    const oldest = aiCache.keys().next().value;
    if (oldest !== undefined) aiCache.delete(oldest);
  }
  aiCache.set(key, { text, expiresAt: Date.now() + AI_CACHE_TTL_MS });
}

function checkRateLimit(ip) {
  const now = Date.now();
  const list = (ipHits.get(ip) || []).filter((t) => t > now - IP_RATE_WINDOW_MS);
  if (list.length >= IP_RATE_LIMIT) {
    ipHits.set(ip, list);
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((list[0] + IP_RATE_WINDOW_MS - now) / 1000)) };
  }
  list.push(now);
  ipHits.set(ip, list);
  if (ipHits.size > 5000) {
    const cutoff = now - IP_RATE_WINDOW_MS;
    for (const [k, times] of ipHits) {
      if (ipHits.size <= 5000) break;
      const last = times[times.length - 1] ?? 0;
      if (last <= cutoff) ipHits.delete(k);
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function getClientIp(request) {
  const direct = request.headers.get("cf-connecting-ip")?.trim();
  if (direct) return `ip:${direct}`;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return `ip:${first}`;
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return `ip:${realIp}`;
  return "ip:unknown";
}

function mean(list) {
  if (!list.length) return 0;
  return list.reduce((a, b) => a + b, 0) / list.length;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function fmtTime(seconds) {
  const total = Math.max(1, Math.round(seconds));
  if (total >= 3600) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fmtPace(secondsPerKm) {
  return `${fmtTime(secondsPerKm)} min/km`;
}

function timeToSeconds(text) {
  const parts = String(text).split(":");
  if (parts.length === 2) return Number(parts[0]) * 60 + Number(parts[1]);
  return Number(text) || 0;
}

// Igual que la web: ritmo equivalente 5K (Riegel) en segundos por km
function eq5kPace(seconds, event) {
  const dist = DISTANCES[event];
  if (!dist || !Number.isFinite(seconds) || seconds <= 0) return 0;
  if (event === "Test 5K") return seconds / 5;
  return (seconds * Math.pow(5000 / dist, 1.06)) / 5;
}

function runnerKeyOf(runner, group) {
  return `${clean(runner)}||${groupTitle(group)}`;
}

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
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function corsHeaders(request, env) {
  const allowedRaw = String(env.ALLOWED_ORIGINS || "*").trim();
  if (allowedRaw === "*") {
    return {
      "access-control-allow-origin": "*",
    };
  }
  const list = allowedRaw.split(",").map((s) => s.trim()).filter(Boolean);
  const reqOrigin = request.headers.get("origin") || "";
  const origin = list.includes(reqOrigin) ? reqOrigin : list[0] || "*";
  return {
    "access-control-allow-origin": origin,
    ...(origin !== "*" ? { vary: "Origin" } : {}),
  };
}

function json(body, status, cors, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...cors,
      ...extra,
    },
  });
}
