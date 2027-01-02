// Worker de análisis con IA para la web del club Runners Madrid Río (v9).
//
// Novedades v9:
//   - Los análisis (/api/corredor, /api/test, /api/grupo) devuelven también
//     `fingerprint` (versión del prompt + huella de los datos exactos del análisis).
//     El navegador guarda el análisis junto con su `fingerprint` y, al volver a abrirlo,
//     lo muestra al instante y manda `fingerprint` en la petición: si la huella coincide,
//     el Worker responde {ok:true, unchanged:true, fingerprint, meta} SIN llamar a Gemini
//     ni devolver texto. Solo cuando hay pruebas nuevas (o cambia el prompt) se genera
//     un análisis nuevo. Es una comprobación barata y no gasta el límite de IA (20/min
//     por IP); el límite se aplica solo cuando hay que devolver un análisis (caché o Gemini).
//
// Novedades v8:
//   - «Nueva prueba»: un corredor de otro grupo (invitado) se guarda en SU grupo
//     (el de la pestaña Corredores), no en el grupo de la prueba. La fila lleva
//     rows[].grupo con su grupo oficial; se valida contra ese grupo y, si en
//     Corredores figura como oculto, sigue oculto en la web pública (no se avisa
//     de que aparecerá). Cada Nombre+Grupo es una ficha distinta: si hay varias
//     personas con el mismo nombre, se elige la pareja nombre+grupo correcta.
//   - rows[].nuevo=true: solo se toma como corredor ya existente si coincide con
//     la plantilla del grupo elegido; si el nombre existe solo en otro grupo, se
//     guarda como corredor nuevo en el grupo de la prueba y se avisa de que ya
//     existe en otro grupo (puede ser otra persona con el mismo nombre).
//
// Cloudflare Worker sin dependencias: se puede pegar tal cual en el editor del
// dashboard de Cloudflare (Workers & Pages > rmr-club-ia > Edit code).
//
// Novedades v7:
//   - Pestaña «Nueva prueba»: además de los corredores del grupo elegido, se pueden
//     elegir corredores de otros grupos y escribir corredores nuevos que aún no están
//     en la pestaña Corredores (rows[].nuevo = true). La lectura de la foto sigue sin
//     asignarlos automáticamente: quedan para elegirlos en la lista de cada fila.
//
// Novedades v6:
//   - Pestaña «Nueva prueba» pensada para ir «de la foto del papel a la hoja»:
//       POST /api/entrenador/leer-papel    (solo entrenador; Gemini con visión) lee
//            una foto de la hoja manuscrita y devuelve los corredores y sus tiempos.
//            Los nombres se emparejan en código con la plantilla del grupo (nunca
//            se adivinan: los dudosos se quedan sin asignar para que el entrenador
//            los elija). No escribe nada.
//       POST /api/entrenador/guardar-prueba (solo entrenador, sin Gemini) valida otra
//            vez contra la hoja y guarda las filas directamente en Resultados a través
//            de un Google Apps Script (secretos SHEETS_APPEND_URL y
//            SHEETS_APPEND_TOKEN). Sigue existiendo «Copiar filas» como alternativa.
//     GET /api/entrenador/nueva-prueba indica si el guardado directo está configurado.
//   - La caché de la hoja se invalida al guardar (la siguiente lectura ya trae las filas nuevas).
//
// Novedades v5:
//   - Patrón de series más fino: además de primera/última serie, cada corredor trae
//     mejorSerie, mejorTiempo, ultimaEsLaMejor, bacheFinal y progresionLimpia, para
//     distinguir "acaba mejor que empieza" de "va de menos a más de verdad" (última
//     serie como la mejor, sin bache final). Los resúmenes por grupo y club añaden
//     deMenosAMasConUltimaComoMejor, ultimaEsLaMejor, conBacheFinal y progresionLimpia.
//   - PROMPT_VERSION pasa a "club-ia-v4" para regenerar la caché con esos matices.
//   - Pestaña «Nueva prueba» en el panel del entrenador: el Worker lee también las
//     pestañas Pruebas y Grupos y ofrece:
//       GET  /api/entrenador/nueva-prueba    (solo entrenador) listas oficiales + plantilla
//       POST /api/entrenador/validar-prueba  (solo entrenador, sin Gemini) valida los
//            tiempos y devuelve las filas TSV de 8 columnas listas para pegar en Resultados.
//
// Novedades v4:
//   - Criterio del entrenador en las series: "ir de menos a más" (empezar algo más
//     contenido y acabar con las últimas repeticiones más rápidas). Los prompts ya
//     no dejan que la IA imponga "clavar los tiempos desde la primera repetición".
//   - Los datos enviados a la IA incluyen el patrón de series por corredor
//     ("patronDeSeries") y su resumen por grupo y por club
//     ("patronDeSeriesDelGrupo", "patronDeSeriesDelClub" y "patronDeSeries" en cada
//     grupo del informe general).
//   - PROMPT_VERSION pasa a "club-ia-v3": los análisis cacheados se regeneran con
//     el nuevo criterio (los que ya existían en caché se sustituyen solos).
//
// Novedades v3:
//   - Pide a Gemini un nivel de razonamiento bajo (generation_config.thinking_level = "low"),
//     porque estos textos son cortos y con el nivel alto por defecto tardaba demasiado.
//   - Espera hasta 30 s al modelo principal; si tarda o falla de forma recuperable
//     (timeout, sobrecarga, modelo no disponible, cuota del modelo), reintenta hasta 22 s
//     con un modelo más rápido (GEMINI_FALLBACK_MODEL, por defecto "gemini-3.5-flash-lite").
//
// Qué hace:
//   - Lee la hoja «Runners Madrid Río - Datos» (pestañas Resultados y Corredores).
//   - Calcula de forma determinista las estadísticas (por corredor, por prueba y por grupo).
//   - Envía solo esas estadísticas a Gemini (la clave nunca sale del Worker) y
//     devuelve el texto generado en español.
//   - Cachea cada análisis 12 h en memoria (la clave de caché incluye los datos,
//     así que si cambia la hoja se regenera) y limita peticiones por IP.
//
// Enfoque:
//   - Nada de competición entre corredores: el foco es mejorar trimestre a trimestre.
//   - El análisis individual (/api/corredor) es público porque se muestra en la ficha
//     de cada corredor; solo usa los datos de ese corredor (sin comparar con nadie).
//   - El análisis general (/api/test) y el de un grupo (/api/grupo) son solo para el
//     entrenador: exigen la cabecera X-Trainer-Key con el secreto TRAINER_KEY.
//
// Variables y secretos del Worker:
//   GEMINI_API_KEY       (obligatorio, secreto)  clave de Google AI Studio
//   TRAINER_KEY          (obligatorio, secreto)  clave del panel del entrenador (no usar RMR27)
//   GEMINI_MODEL         (opcional)              por defecto "gemini-helium"
//   GEMINI_THINKING_LEVEL(opcional)              "low" por defecto (minimal|low|medium|high|xhigh; "none" lo desactiva)
//   GEMINI_FALLBACK_MODEL(opcional)              "gemini-3.5-flash-lite" por defecto (vacío lo desactiva)
//   SHEETS_APPEND_URL    (opcional, secreto)     URL /exec del Apps Script que guarda filas en Resultados
//   SHEETS_APPEND_TOKEN  (opcional, secreto)     clave larga compartida con ese Apps Script (mín. 16 caracteres)
//   SHEET_ID             (opcional)              hoja del club
//   CACHE_TTL_SECONDS    (opcional)              caché de la hoja, 60 s
//   ALLOWED_ORIGINS      (opcional)              "*" por defecto, o lista separada por comas
//
// Rutas:
//   GET  /                          información del Worker
//   GET  /api/health                {ok:true}
//   GET  /api/opciones              {season, tests:[...], groups:[...]}
//   GET  /api/entrenador/verificar  (cabecera X-Trainer-Key) -> {ok:true}
//   GET  /api/entrenador/nueva-prueba   (entrenador) listas oficiales (Pruebas, Grupos) y plantilla
//   POST /api/entrenador/validar-prueba (entrenador, sin Gemini) valida tiempos -> filas TSV
//        (rows[].nuevo=true corredor nuevo; rows[].grupo=<oficial> invitado que se guarda en su grupo)
//   POST /api/entrenador/leer-papel     (entrenador, Gemini con visión) foto -> corredores y tiempos
//   POST /api/entrenador/guardar-prueba (entrenador, sin Gemini) valida y guarda en Resultados
//   POST /api/corredor              {runner, group, fingerprint?}              -> análisis individual (público)
//   POST /api/test                  {month, event, tipo, fingerprint?}          -> "cronica" | "informe" (entrenador)
//   POST /api/grupo                 {month, event, group, fingerprint?}         -> informe del grupo (entrenador)
//   Los POST de análisis devuelven {ok:true, text, cached, meta, fingerprint}. Si el cuerpo
//   trae fingerprint y coincide con los datos actuales, devuelven {ok:true, unchanged:true,
//   fingerprint, meta} (sin texto y sin llamar a Gemini).

const DEFAULT_SHEET_ID = "1Yz4bLaoBl0P3KL4e_9V6oLGqvi0_w_l_K3cc9zDFB4g";
const DEFAULT_CACHE_TTL_SECONDS = 60;
const DEFAULT_GEMINI_MODEL = "gemini-helium";
const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_THINKING_LEVEL = "low";
const THINKING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const GEMINI_TIMEOUT_MS = 30000;
const GEMINI_FALLBACK_TIMEOUT_MS = 22000;
const FETCH_TIMEOUT_MS = 15000;
const MAX_BODY_LENGTH = 8192;
const MAX_VALIDATE_BODY_LENGTH = 65536;
const MAX_VALIDATE_ROWS = 600;
const MAX_IMAGE_BODY_LENGTH = 8000000;
const MAX_IMAGE_BASE64_LENGTH = 7000000;
const MIN_IMAGE_BASE64_LENGTH = 100;
const VISION_TIMEOUT_MS = 40000;
const VISION_FALLBACK_TIMEOUT_MS = 28000;
const SHEET_APPEND_TIMEOUT_MS = 15000;
const MAX_PROMPT_LENGTH = 36000;
const AI_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const AI_CACHE_MAX = 300;
const IP_RATE_LIMIT = 20;
const IP_RATE_WINDOW_MS = 60 * 1000;
const TRAINER_FAIL_LIMIT = 8;
const TRAINER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const PROMPT_VERSION = "club-ia-v4";
const TRAINER_PATHS = new Set(["/api/test", "/api/grupo"]);
const PUBLIC_ACCESS_CODE = "RMR27";

const EVENT_NAMES = ["Test 5K", "Series 900m", "Series 950m", "Series 1000m", "Series 1350m"];
const EVENT_ORDER = { "Test 5K": 1, "Series 900m": 2, "Series 950m": 3, "Series 1000m": 4, "Series 1350m": 5 };
const DISTANCES = { "Test 5K": 5000, "Series 900m": 900, "Series 950m": 950, "Series 1000m": 1000, "Series 1350m": 1350 };
// Mismo orden de meses que usa la web (curso escolar: octubre -> septiembre).
const MONTH_ORDER = ["octubre", "noviembre", "diciembre", "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre"];
// Criterio del entrenador para las series (se incluye en los prompts de la IA).
const SERIES_CRITERION =
  'Criterio del entrenador sobre las series: la idea es ir de menos a más, es decir, empezar algo más contenido y hacer las últimas repeticiones más rápidas que las primeras, a ser posible con la última como la más rápida de todas (sin bache final). No propongas como objetivo "clavar" o repetir el mismo tiempo desde la primera repetición. Si propones entrenamientos de series, plantéalos con esa progresión (de menos a más).';

let sheetCache = { data: null, at: 0, sheetId: "" };
const aiCache = new Map();
const ipHits = new Map();
const trainerFails = new Map();

class HttpError extends Error {
  constructor(status, message, code = "") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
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
          "access-control-allow-headers": "content-type, x-trainer-key",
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
            version: 9,
            descripcion: "Análisis con IA de Runners Madrid Río (datos de Google Sheets + Gemini)",
            endpoints: {
              health: "GET /api/health",
              opciones: "GET /api/opciones",
              entrenador: "GET /api/entrenador/verificar (cabecera X-Trainer-Key)",
              nuevaPrueba: "GET /api/entrenador/nueva-prueba (solo entrenador; cabecera X-Trainer-Key)",
              validarPrueba: "POST /api/entrenador/validar-prueba {season, quarter, month, group, event, rows} (solo entrenador; no usa Gemini; rows[].nuevo=true para corredor nuevo; rows[].grupo=<grupo oficial> para invitados que se guardan en su grupo)",
              leerPapel: "POST /api/entrenador/leer-papel {group, event, image} (solo entrenador; Gemini lee la foto del papel)",
              guardarPrueba: "POST /api/entrenador/guardar-prueba {season, quarter, month, group, event, rows} (solo entrenador; valida y guarda en Resultados)",
              corredor: "POST /api/corredor {runner, group, fingerprint?} (público; para la ficha del corredor; fingerprint opcional: si coincide con los datos actuales devuelve unchanged:true sin llamar a Gemini)",
              test: "POST /api/test {month, event, tipo: 'cronica' | 'informe', fingerprint?} (solo entrenador; fingerprint opcional)",
              grupo: "POST /api/grupo {month, event, group, fingerprint?} (solo entrenador; fingerprint opcional)",
            },
          }, 200, cors);
        }
        if (path === "/api/health") return json({ ok: true }, 200, cors);
        if (path === "/api/opciones") {
          const data = await getSheetData(env);
          return json(buildOptions(data), 200, { ...cors, "cache-control": "public, max-age=60" });
        }
        if (path === "/api/entrenador/verificar") {
          const failure = authenticateTrainer(request, env);
          if (failure) return trainerErrorResponse(failure, cors);
          return json({ ok: true }, 200, cors);
        }
        if (path === "/api/entrenador/nueva-prueba") {
          const failure = authenticateTrainer(request, env);
          if (failure) return trainerErrorResponse(failure, cors);
          const data = await getSheetData(env);
          const options = buildNuevaPruebaOptions(data);
          options.guardarEnHoja = sheetsAppendConfig(env).configured;
          return json(options, 200, cors);
        }
        return json({ ok: false, error: "Ruta no encontrada." }, 404, cors);
      }

      if (request.method !== "POST") {
        return json({ ok: false, error: "Método no permitido." }, 405, cors);
      }

      if (path === "/api/entrenador/validar-prueba") {
        // Validación de la pestaña «Nueva prueba»: solo entrenador, sin Gemini y sin
        // gastar el límite de peticiones de IA (el entrenador puede validar muchas veces).
        const failure = authenticateTrainer(request, env);
        if (failure) return trainerErrorResponse(failure, cors);
        const raw = await request.text();
        if (raw.length > MAX_VALIDATE_BODY_LENGTH) {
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
        return json(validateNewTest(data, body), 200, cors);
      }

      if (path === "/api/entrenador/leer-papel") {
        // Lectura de la foto del papel con Gemini (solo entrenador; sí consume el límite de IA).
        const failure = authenticateTrainer(request, env);
        if (failure) return trainerErrorResponse(failure, cors);
        const raw = await request.text();
        if (raw.length > MAX_IMAGE_BODY_LENGTH) {
          return json({ ok: false, error: "La foto es demasiado grande. Prueba con una foto algo más pequeña." }, 413, cors);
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
        const ip = getClientIp(request);
        const decision = checkRateLimit(ip);
        if (!decision.allowed) {
          return json(
            { ok: false, error: "Has hecho demasiadas lecturas de fotos en poco tiempo. Espera unos segundos e inténtalo de nuevo." },
            429,
            { ...cors, "retry-after": String(decision.retryAfterSeconds) },
          );
        }
        const data = await getSheetData(env);
        return json(await leerPapel(data, body, env), 200, cors);
      }

      if (path === "/api/entrenador/guardar-prueba") {
        // Guardado directo en Resultados (solo entrenador, sin Gemini): valida otra vez
        // contra la hoja y envía las filas al Apps Script configurado en los secretos.
        const failure = authenticateTrainer(request, env);
        if (failure) return trainerErrorResponse(failure, cors);
        const raw = await request.text();
        if (raw.length > MAX_VALIDATE_BODY_LENGTH) {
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
        return json(await guardarPrueba(env, body), 200, cors);
      }

      if (path !== "/api/corredor" && path !== "/api/test" && path !== "/api/grupo") {
        return json({ ok: false, error: "Ruta no encontrada." }, 404, cors);
      }

      const ip = getClientIp(request);
      if (TRAINER_PATHS.has(path)) {
        const failure = authenticateTrainer(request, env);
        if (failure) return trainerErrorResponse(failure, cors);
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
      const facts =
        path === "/api/corredor"
          ? buildRunnerFacts(data, body)
          : path === "/api/grupo"
            ? buildGroupFacts(data, body)
            : buildTestFacts(data, body);

      // Huella del análisis: datos exactos (facts) + versión del prompt. El navegador la
      // guarda con el texto y la reenvía para saber si hay pruebas nuevas sin llamar a Gemini.
      const factsHash = hash(JSON.stringify(facts));
      const fingerprint = `${PROMPT_VERSION}:${factsHash}`;
      const clientFingerprint =
        typeof body.fingerprint === "string" ? body.fingerprint.trim().slice(0, 80) : "";
      if (clientFingerprint && clientFingerprint === fingerprint) {
        // Comprobación barata: no gasta el límite de IA (no se llama a Gemini).
        return json({ ok: true, unchanged: true, fingerprint, meta: facts.meta }, 200, cors);
      }

      // El límite de IA se aplica solo cuando de verdad hay que responder con un análisis
      // (caché del Worker o Gemini), no en las comprobaciones «sin cambios».
      const decision = checkRateLimit(ip);
      if (!decision.allowed) {
        return json(
          { ok: false, error: "Has hecho demasiadas peticiones de IA en poco tiempo. Espera unos segundos e inténtalo de nuevo." },
          429,
          { ...cors, "retry-after": String(decision.retryAfterSeconds) },
        );
      }

      const cacheKey = `${path}:${factsHash}:${PROMPT_VERSION}`;
      const cachedText = readAiCache(cacheKey);
      if (cachedText) {
        return json({ ok: true, cached: true, fingerprint, text: cachedText, meta: facts.meta }, 200, cors);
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
      return json({ ok: true, cached: false, fingerprint, text: generated.body.text, meta: facts.meta }, 200, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status, cors);
      }
      console.error("rmr-club-ia error:", err && err.message ? err.message : err);
      const message = err && err.message ? err.message : "No se pudo completar el análisis.";
      return json({ ok: false, error: message }, 502, cors);
    }
  },
};

// ---------------------------------------------------------------------------
// Acceso del entrenador (secreto TRAINER_KEY + cabecera X-Trainer-Key)
// ---------------------------------------------------------------------------

function trainerConfigProblem(env) {
  const key = typeof env.TRAINER_KEY === "string" ? env.TRAINER_KEY.trim() : "";
  if (!key) {
    return "El panel del entrenador requiere configurar TRAINER_KEY como secreto en el Worker (Cloudflare → Worker → Settings → Variables and Secrets).";
  }
  if (key.toUpperCase() === PUBLIC_ACCESS_CODE) {
    return "TRAINER_KEY no puede ser el código público del club (RMR27). Elige una clave larga y secreta distinta.";
  }
  if (key.length < 10) {
    return "TRAINER_KEY es demasiado corta. Usa al menos 10 caracteres (mejor una frase larga fácil de recordar).";
  }
  return "";
}

function authenticateTrainer(request, env) {
  const problem = trainerConfigProblem(env);
  if (problem) return { status: 500, message: problem };

  const ip = getClientIp(request);
  const now = Date.now();
  const fails = (trainerFails.get(ip) || []).filter((t) => t > now - TRAINER_FAIL_WINDOW_MS);
  if (fails.length >= TRAINER_FAIL_LIMIT) {
    trainerFails.set(ip, fails);
    const retryAfter = Math.max(1, Math.ceil((fails[0] + TRAINER_FAIL_WINDOW_MS - now) / 1000));
    return {
      status: 429,
      message: "Demasiados intentos con clave incorrecta. Espera unos minutos antes de volver a intentarlo.",
      headers: { "retry-after": String(retryAfter) },
    };
  }

  const expected = String(env.TRAINER_KEY).trim();
  const suppliedRaw = request.headers.get("x-trainer-key");
  const supplied = suppliedRaw === null ? "" : String(suppliedRaw).trim();
  if (!supplied || !safeEqual(supplied, expected)) {
    fails.push(now);
    trainerFails.set(ip, fails);
    pruneMap(trainerFails, 5000, (times) => (times[times.length - 1] ?? 0) > now - TRAINER_FAIL_WINDOW_MS);
    return { status: 401, message: "Clave de entrenador incorrecta." };
  }

  if (fails.length) trainerFails.delete(ip);
  return null;
}

function trainerErrorResponse(failure, cors) {
  const headers = { ...cors };
  if (failure.headers) Object.assign(headers, failure.headers);
  if (failure.status === 429) return json({ ok: false, error: failure.message }, 429, headers);
  return json({ ok: false, error: failure.message }, failure.status, headers);
}

function safeEqual(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function pruneMap(map, maxSize, keep) {
  if (map.size <= maxSize) return;
  for (const [key, value] of map) {
    if (map.size <= maxSize) break;
    if (!keep(value)) map.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Lectura de la hoja (misma lógica que club-sheet-worker.js)
// ---------------------------------------------------------------------------

async function getSheetData(env, opts = {}) {
  const sheetId = String(env.SHEET_ID || DEFAULT_SHEET_ID).trim();
  const ttlSeconds = Number(env.CACHE_TTL_SECONDS ?? DEFAULT_CACHE_TTL_SECONDS);
  const ttlMs = (Number.isFinite(ttlSeconds) && ttlSeconds >= 0 ? ttlSeconds : DEFAULT_CACHE_TTL_SECONDS) * 1000;
  const now = Date.now();
  const fresh = opts && opts.fresh === true;
  if (!fresh && sheetCache.data && sheetCache.sheetId === sheetId && now - sheetCache.at < ttlMs) return sheetCache.data;

  const [resultRows, runnerRows, pruebasRows, gruposRows] = await Promise.all([
    fetchTab(sheetId, "Resultados"),
    fetchTab(sheetId, "Corredores").catch(() => []),
    fetchTab(sheetId, "Pruebas").catch(() => []),
    fetchTab(sheetId, "Grupos").catch(() => []),
  ]);
  const data = buildSheetData(resultRows, runnerRows, sheetId, pruebasRows, gruposRows);
  sheetCache = { data, at: now, sheetId };
  return data;
}

async function fetchTab(sheetId, name) {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(name)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { redirect: "follow", signal: controller.signal, headers: { "user-agent": "rmr-club-ia/2.0" } });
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

function buildSheetData(resultRows, runnerRows, sheetId, pruebasRows = [], gruposRows = []) {
  if (!resultRows.length) throw new Error("La pestaña «Resultados» está vacía o no se puede leer.");
  const header = (resultRows[0] || []).map((x) => String(x || "").trim());
  if (header[0] !== "Temporada" || header[4] !== "Nombre" || header[5] !== "Prueba") {
    throw new Error("No se reconoce la pestaña «Resultados». ¿Tiene las columnas Temporada…Tiempo y se llama exactamente «Resultados»?");
  }

  const allowed = new Set(EVENT_NAMES);
  const records = [];
  const seen = new Set();
  // Índice de filas ya existentes (incluida la clave de cada fila) para que la pestaña
  // «Nueva prueba» avise de duplicados antes de pegar nada en la hoja.
  const existingResults = new Map();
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
    if (normalizeQuarter(quarterRaw)) {
      const key = resultKeyOf(season, quarterRaw, month, group, runner, eventRaw, split);
      if (!existingResults.has(key)) existingResults.set(key, timeRaw);
    }
    const quarter = normalizeQuarter(quarterRaw);
    if (!quarter) continue;
    const event = normalizeEvent(eventRaw);
    if (!allowed.has(event)) continue;
    const seconds = parseTime(timeRaw);
    if (!seconds) continue;
    const id = `${season}|${quarterRaw}|${month}|${group}|${runner}|${event}|${split}|${seconds}`;
    if (seen.has(id)) continue;
    seen.add(id);
    records.push({ id, season, quarter, month, order: 0, runner, group, event, split, seconds });
  }

  const { hiddenRunners, roster, fullRoster } = parseRunners(runnerRows);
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
    fullRoster,
    existingResults,
    pruebas: parsePruebasTab(pruebasRows),
    grupos: parseGruposTab(gruposRows),
  };
}

function parseRunners(rows) {
  const hiddenRunners = [];
  const roster = [];
  const fullRoster = [];
  if (!rows.length) return { hiddenRunners, roster, fullRoster };
  const header = (rows[0] || []).map((x) => clean(x));
  const idxName = header.indexOf("Nombre");
  const idxGroups = header.indexOf("Grupo(s)");
  const idxHidden = header.indexOf("Oculto");
  if (idxName === -1 || idxGroups === -1 || idxHidden === -1) return { hiddenRunners, roster, fullRoster };
  const seenHidden = new Set();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    const runner = clean(r[idxName]);
    if (!runner) continue;
    const groups = clean(r[idxGroups]).split(",").map((g) => g.trim()).filter(Boolean);
    const oculto = stripAccents(clean(r[idxHidden])).toLowerCase() === "si";
    fullRoster.push({ nombre: runner, grupos: groups, gruposTitulo: groups.map((g) => groupTitle(g)), oculto });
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
  return { hiddenRunners, roster, fullRoster };
}

function parsePruebasTab(rows) {
  const events = [];
  if (rows && rows.length) {
    const header = (rows[0] || []).map((x) => clean(x));
    const iName = header.indexOf("Nombre");
    const iDist = header.indexOf("Distancia (m)");
    const iOrder = header.indexOf("Orden");
    const iActive = header.indexOf("Activa");
    if (iName !== -1) {
      const seen = new Set();
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        if (!r) continue;
        const nombre = clean(r[iName]);
        if (!nombre || seen.has(nombre)) continue;
        seen.add(nombre);
        const distancia = (iDist !== -1 ? Number(clean(r[iDist])) : 0) || DISTANCES[nombre] || 0;
        const ordenRaw = iOrder !== -1 ? Number(clean(r[iOrder])) : 0;
        const activa = iActive === -1 ? true : !/^no$/i.test(stripAccents(clean(r[iActive])));
        events.push({
          nombre,
          distancia,
          orden: Number.isFinite(ordenRaw) && ordenRaw > 0 ? ordenRaw : events.length + 1,
          activa,
          tipo: nombre === "Test 5K" ? "5k" : /^series/i.test(nombre) ? "series" : "otra",
          soportada: EVENT_NAMES.includes(nombre),
        });
      }
    }
  }
  if (events.length) {
    events.sort((a, b) => a.orden - b.orden || a.nombre.localeCompare(b.nombre));
    return events;
  }
  // Si la pestaña Pruebas no existe o está vacía, usar las pruebas que entiende el Worker.
  return EVENT_NAMES.map((nombre, i) => ({
    nombre,
    distancia: DISTANCES[nombre] || 0,
    orden: i + 1,
    activa: true,
    tipo: nombre === "Test 5K" ? "5k" : "series",
    soportada: true,
  }));
}

function parseGruposTab(rows) {
  const groups = [];
  if (rows && rows.length) {
    const header = (rows[0] || []).map((x) => clean(x));
    const iName = header.indexOf("Nombre");
    const iOrder = header.indexOf("Orden");
    const iActive = header.indexOf("Activo");
    if (iName !== -1) {
      const seen = new Set();
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        if (!r) continue;
        const nombre = clean(r[iName]);
        if (!nombre || seen.has(nombre)) continue;
        seen.add(nombre);
        const ordenRaw = iOrder !== -1 ? Number(clean(r[iOrder])) : 0;
        const activo = iActive === -1 ? true : !/^no$/i.test(stripAccents(clean(r[iActive])));
        groups.push({
          nombre,
          titulo: groupTitle(nombre),
          activo,
          orden: Number.isFinite(ordenRaw) && ordenRaw > 0 ? ordenRaw : groups.length + 1,
        });
      }
    }
  }
  groups.sort((a, b) => a.orden - b.orden || naturalGroupCompare(a.titulo, b.titulo));
  return groups;
}

// Clave canónica de una fila de Resultados (sin el tiempo) para detectar duplicados.
function canonicalSplit(raw) {
  const t = clean(raw);
  const m = t.match(/^serie\s*(\d+)$/i);
  if (m) return `Serie ${Number(m[1])}`;
  if (/^2[.,]5\s*k$/i.test(t)) return "2.5K";
  if (/^5\s*k$/i.test(t)) return "5K";
  return t;
}

function resultKeyOf(season, quarterRaw, month, group, runner, eventRaw, split) {
  const quarter = normalizeQuarter(quarterRaw) || clean(quarterRaw);
  const monthKey = stripAccents(clean(month)).toLowerCase();
  return [clean(season), quarter, monthKey, groupTitle(group), clean(runner), normalizeEvent(clean(eventRaw)), canonicalSplit(split)].join("|");
}

// ---------------------------------------------------------------------------
// Opciones para los desplegables del panel del entrenador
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

  const groupSet = new Set();
  for (const r of visible) groupSet.add(groupTitle(r.group));
  const groups = [...groupSet].sort(naturalGroupCompare);

  return { ok: true, season: data.season, tests, groups };
}

// ---------------------------------------------------------------------------
// Pestaña «Nueva prueba» del panel del entrenador:
// listas oficiales (Pruebas, Grupos, Corredores) y validación de tiempos.
// Nada de esto llama a Gemini; el entrenador copia las filas y las pega en Resultados.
// ---------------------------------------------------------------------------

const SERIES_MAX = 6;
const SERIES_TIME_RANGE = { min: 90, max: 1200, label: "1:30 y 20:00" };
const HALF_5K_TIME_RANGE = { min: 360, max: 2700, label: "6:00 y 45:00" };
const FULL_5K_TIME_RANGE = { min: 720, max: 5400, label: "12:00 y 90:00" };

function capitalizeMonth(month) {
  const text = clean(month);
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

function officialGroups(data) {
  let groups = (data.grupos || []).slice();
  if (!groups.length) {
    const map = new Map();
    for (const r of data.fullRoster || []) {
      for (const g of r.grupos || []) {
        if (!map.has(g)) map.set(g, { nombre: g, titulo: groupTitle(g), activo: true, orden: map.size + 1 });
      }
    }
    groups = [...map.values()];
  }
  return groups;
}

function buildNuevaPruebaOptions(data) {
  const seasonsSet = new Set(data.seasons || []);
  if (data.season) seasonsSet.add(data.season);
  const seasons = [...seasonsSet].sort();
  const groups = officialGroups(data);
  return {
    ok: true,
    season: data.season || seasons[seasons.length - 1] || "",
    seasons,
    quarters: ["1", "2", "3"],
    months: MONTH_ORDER.map(capitalizeMonth),
    events: (data.pruebas || []).map((p) => ({
      nombre: p.nombre,
      distancia: p.distancia,
      orden: p.orden,
      activa: p.activa !== false,
      tipo: p.tipo,
      soportada: p.soportada === true && EVENT_NAMES.includes(p.nombre),
    })),
    groups: groups.map((g) => ({
      nombre: g.nombre,
      titulo: g.titulo || groupTitle(g.nombre),
      activo: g.activo !== false,
      orden: g.orden,
    })),
    roster: (data.fullRoster || []).map((r) => ({
      nombre: r.nombre,
      grupos: r.grupos || [],
      gruposTitulo: r.gruposTitulo || (r.grupos || []).map((g) => groupTitle(g)),
      oculto: r.oculto === true,
    })),
    supportedEvents: EVENT_NAMES.slice(),
    maxSeries: SERIES_MAX,
    sheet: "Resultados",
    columnas: ["Temporada", "Trimestre", "Mes", "Grupo", "Nombre", "Prueba", "Parcial / Serie", "Tiempo"],
  };
}

// Acepta 4:26, 04:26, 4.26, 4,26, 4'26 o 4m26 y devuelve segundos. No admite "426" (ambiguo).
function parseFlexibleTime(raw) {
  let t = clean(raw).replace(/\s+/g, "");
  t = t.replace(/[’'´`]/g, ":").replace(/[.,]/g, ":");
  t = t.replace(/^(\d{1,3})m(\d{1,2})s?$/i, "$1:$2");
  const m = t.match(/^(\d{1,3}):(\d{1,2})$/);
  if (!m) return { seconds: 0, problem: "formato" };
  const minutes = Number(m[1]);
  const seconds = Number(m[2]);
  if (seconds > 59) return { seconds: 0, problem: "segundos" };
  const total = minutes * 60 + seconds;
  if (total <= 0) return { seconds: 0, problem: "formato" };
  return { seconds: total, problem: "" };
}

// Formato de la hoja: minutos sin cero inicial y segundos con dos cifras (4:26, 12:05).
function fmtSheetTime(seconds) {
  const total = Math.max(1, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function validateNewTest(data, body) {
  const season = clean(body.season);
  const quarterInput = clean(body.quarter);
  const monthInput = clean(body.month);
  const groupInput = clean(body.group);
  const eventInput = clean(body.event);
  if (!Array.isArray(body.rows)) throw new HttpError(400, "Indica las filas de tiempos (rows).");
  if (!season || !quarterInput || !monthInput || !groupInput || !eventInput) {
    throw new HttpError(400, "Indica temporada, trimestre, mes, grupo y prueba.");
  }
  if (season.length > 20 || quarterInput.length > 20 || monthInput.length > 30 || groupInput.length > 100 || eventInput.length > 60) {
    throw new HttpError(400, "Algún dato de la prueba es demasiado largo.");
  }
  const rows = body.rows;
  if (rows.length > MAX_VALIDATE_ROWS) throw new HttpError(400, "Demasiadas filas para validar.");

  const errors = [];
  const warnings = [];
  const addError = (mensaje, runner = "", split = "", grupo = "") => errors.push({ mensaje, runner, split, grupo });
  const addWarning = (mensaje, runner = "", split = "", grupo = "") => warnings.push({ mensaje, runner, split, grupo });

  // Temporada
  if (!/^\d{4}\/\d{4}$/.test(season)) addError("La temporada debe tener el formato 2026/2027.");
  else if (data.season && season !== data.season) {
    addWarning(`La temporada ${season} no es la que hay ahora en la hoja (${data.season}). Revisa que sea correcta.`);
  }

  // Trimestre (la hoja usa 1, 2 o 3)
  const quarterNorm = normalizeQuarter(quarterInput);
  if (!quarterNorm) addError("Trimestre no válido: elige 1, 2 o 3.");
  const quarterOut = quarterNorm ? quarterNorm.replace(/^Trimestre\s+/i, "") : quarterInput;

  // Mes (orden escolar)
  const monthKey = stripAccents(monthInput).toLowerCase();
  const monthName = MONTH_ORDER.find((m) => m === monthKey);
  if (!monthName) addError(`Mes no válido: «${monthInput}».`);
  const monthOut = capitalizeMonth(monthName || monthInput);

  // Grupo oficial (pestaña Grupos). El grupo elegido es el de la prueba; cada fila
  // puede guardarse en otro grupo oficial (invitado que se asigna a su grupo).
  const groups = officialGroups(data);
  const findGroupEntry = (raw) => {
    const t = clean(raw).toLowerCase();
    if (!t) return null;
    return (
      groups.find((g) => clean(g.nombre).toLowerCase() === t) ||
      groups.find((g) => clean(g.titulo || groupTitle(g.nombre)).toLowerCase() === t)
    );
  };
  const groupEntry = findGroupEntry(groupInput);
  const groupOut = groupEntry ? groupEntry.nombre : groupInput;
  const groupKey = clean(groupOut).toLowerCase();
  if (!groupEntry) addError(`El grupo «${groupInput}» no está en la pestaña Grupos.`);
  const rosterAll = data.fullRoster || [];
  const groupRunners = rosterAll
    .filter((r) => (r.grupos || []).some((g) => clean(g).toLowerCase() === groupKey))
    .map((r) => r.nombre);
  if (groupEntry && !groupRunners.length) {
    addWarning(`No hay corredores en la plantilla (pestaña Corredores) para ${groupOut}.`);
  }

  // Prueba oficial (pestaña Pruebas) y soporte real en web + análisis
  const events = data.pruebas && data.pruebas.length ? data.pruebas : parsePruebasTab([]);
  const eventEntry =
    events.find((p) => p.nombre.toLowerCase() === eventInput.toLowerCase()) ||
    events.find((p) => normalizeEvent(p.nombre).toLowerCase() === normalizeEvent(eventInput).toLowerCase());
  const eventOut = eventEntry ? eventEntry.nombre : normalizeEvent(eventInput);
  const is5k = eventOut === "Test 5K";
  if (!eventEntry) addError(`La prueba «${eventInput}» no está en la pestaña Pruebas.`);
  else if (!eventEntry.soportada || !EVENT_NAMES.includes(eventOut)) {
    addError(`La prueba «${eventOut}» todavía no está soportada por la web ni por el análisis (solo ${EVENT_NAMES.join(", ")}). No copies filas hasta actualizar la web.`);
  }

  // Coherencia mes ↔ trimestre con lo que ya hay en la hoja
  if (quarterNorm && monthName && data.existingResults) {
    const otherQuarters = new Set();
    for (const key of data.existingResults.keys()) {
      const [s, q, mo] = key.split("|");
      if (s === season && mo === monthKey && q && q !== quarterNorm) otherQuarters.add(q);
    }
    if (otherQuarters.size) {
      addError(`En ${monthOut} la hoja ya tiene datos en ${[...otherQuarters].join(", ")}, no en ${quarterNorm}. Revisa el mes o el trimestre.`);
    }
  }

  // Índices de Corredores: por nombre, por persona (sin tildes) y por pareja nombre+grupo.
  // Cada Nombre+Grupo es una ficha/persona distinta: puede haber varias personas con el mismo nombre.
  const rosterByName = new Map();
  const rosterByPerson = new Map();
  const rosterByGroup = new Map();
  const groupRosterByLower = new Map();
  const groupRosterByPerson = new Map();
  let pairOrder = 0;
  rosterAll.forEach((r, idx) => {
    const nombre = clean(r.nombre);
    if (!nombre) return;
    const grupos = (r.grupos || []).map(clean).filter(Boolean);
    const info = {
      runner: nombre,
      order: idx,
      grupos,
      gruposTitulo: (r.gruposTitulo || grupos.map((g) => groupTitle(g))).slice(),
      oculto: r.oculto === true,
    };
    const k = nombre.toLowerCase();
    if (!rosterByName.has(k)) rosterByName.set(k, info);
    const pk = personKey(nombre);
    if (pk && !rosterByPerson.has(pk)) rosterByPerson.set(pk, info);
    grupos.forEach((g) => {
      const gk = clean(g).toLowerCase();
      const pairKey = `${gk}|${k}`;
      if (!rosterByGroup.has(pairKey)) rosterByGroup.set(pairKey, { ...info, grupo: g, order: pairOrder++ });
      if (gk === groupKey) {
        if (!groupRosterByLower.has(k)) groupRosterByLower.set(k, info);
        if (pk && !groupRosterByPerson.has(pk)) groupRosterByPerson.set(pk, info);
      }
    });
  });
  const inSelectedGroup = (info) => (info.grupos || []).some((g) => clean(g).toLowerCase() === groupKey);
  const groupOrder = new Map(groupRunners.map((n, i) => [n.toLowerCase(), i]));
  const seenSubmit = new Set();
  const valid = [];
  const declaredByRunner = new Map();
  // Corredores nuevos (no están en Corredores): solo si la fila trae nuevo: true.
  // Se canoniza por la primera forma escrita (sin distinguir mayúsculas).
  const newRunners = new Map();
  const warnedGuests = new Set();
  const warnedNew = new Set();
  const NEW_RUNNER_NAME_RE = /^[\p{L}\p{M}]+(?:[ .'’\-][\p{L}\p{M}]+)*\.?$/u;

  rows.forEach((row, index) => {
    const rawRunner = clean(row && row.runner);
    const rawSplit = clean(row && row.split);
    const rawTime = clean(row && row.time);
    if (!rawRunner && !rawSplit && !rawTime) return;
    const line = index + 1;
    if (!rawRunner) {
      addError(`Fila ${line}: falta el corredor.`);
      return;
    }
    if (!rawSplit) {
      addError(`Fila ${line} (${rawRunner}): falta la serie o parcial.`, rawRunner);
      return;
    }
    if (!rawTime) {
      addError(`Fila ${line} (${rawRunner} · ${rawSplit}): falta el tiempo.`, rawRunner, rawSplit);
      return;
    }
    if (rawRunner.length > 80 || rawSplit.length > 40 || rawTime.length > 20) {
      addError(`Fila ${line}: algún valor es demasiado largo.`);
      return;
    }
    const rawLower = rawRunner.toLowerCase();
    const wantsNew = row && row.nuevo === true;
    const rawGroup = clean(row && row.grupo);
    let rInfo = null;
    let runnerOut = rawRunner;
    let isNew = false;
    let destOut = groupOut;
    let destKey = groupKey;

    if (wantsNew) {
      // Si coincide (sin mayúsculas ni tildes) con alguien de la plantilla del grupo
      // elegido, es ese corredor oficial. Si solo existe en otro grupo, puede ser
      // otra persona con el mismo nombre: se guarda como nuevo en el grupo de la prueba.
      const existingInGroup = groupRosterByLower.get(rawLower) || groupRosterByPerson.get(personKey(rawRunner));
      if (existingInGroup) {
        rInfo = existingInGroup;
        runnerOut = existingInGroup.runner;
      } else {
        const newName = clean(rawRunner);
        if (newName.length < 2 || newName.length > 80) {
          addError(`Fila ${line}: el nombre del corredor nuevo debe tener entre 2 y 80 caracteres.`, rawRunner, rawSplit, groupOut);
          return;
        }
        if (!NEW_RUNNER_NAME_RE.test(newName)) {
          addError(
            `Nombre de corredor nuevo no válido: «${newName}». Usa solo letras, espacios, guiones o apóstrofos (sin números ni símbolos).`,
            rawRunner,
            rawSplit,
            groupOut,
          );
          return;
        }
        const nk = newName.toLowerCase();
        let known = newRunners.get(nk);
        if (!known) {
          known = { runner: newName, order: newRunners.size };
          newRunners.set(nk, known);
        }
        runnerOut = known.runner;
        isNew = true;
        if (!warnedNew.has(nk)) {
          warnedNew.add(nk);
          const other = rosterByPerson.get(personKey(newName)) || rosterByName.get(nk);
          if (other) {
            const where = other.gruposTitulo.length ? other.gruposTitulo.join(", ") : "otro grupo";
            addWarning(
              `«${runnerOut}» no está en ${groupOut} según Corredores: se guardará como corredor nuevo en Resultados (${groupOut}). Añádelo a Corredores para que cuente en la plantilla y en la asistencia.`,
              runnerOut,
              "",
              groupOut,
            );
            addWarning(
              `Ya existe «${other.runner}» en Corredores en otro grupo (${where}): si es la misma persona, elígela en «Otros grupos (invitados)» para guardarla en su grupo; si es otra persona con el mismo nombre, se guardará como nueva en ${groupOut}.`,
              runnerOut,
              "",
              groupOut,
            );
          } else {
            addWarning(
              `«${runnerOut}» no está en la pestaña Corredores: se guardará como corredor nuevo en Resultados (${groupOut}). Añádelo a Corredores para que cuente en la plantilla y en la asistencia.`,
              runnerOut,
              "",
              groupOut,
            );
          }
        }
      }
    } else if (rawGroup) {
      // Fila con grupo destino explícito (invitado de otro grupo que se guarda en su grupo).
      const gEntry = findGroupEntry(rawGroup);
      if (!gEntry) {
        addError(`El grupo «${rawGroup}» no está en la pestaña Grupos.`, rawRunner, rawSplit);
        return;
      }
      const dOut = gEntry.nombre;
      const dKey = clean(dOut).toLowerCase();
      const hit = rosterByGroup.get(`${dKey}|${rawLower}`);
      if (!hit) {
        const any = rosterByName.get(rawLower);
        if (any) {
          const where = any.gruposTitulo.length ? any.gruposTitulo.join(", ") : "otro grupo";
          addError(`«${any.runner}» no está en ${dOut} según Corredores (está en ${where}).`, rawRunner, rawSplit, dOut);
        } else {
          addError(`«${rawRunner}» no está en la pestaña Corredores (revisa el nombre o los apodos).`, rawRunner, rawSplit);
        }
        return;
      }
      rInfo = hit;
      runnerOut = hit.runner;
      destOut = dOut;
      destKey = dKey;
    } else {
      const inGroupHit = groupRosterByLower.get(rawLower);
      if (inGroupHit) {
        rInfo = inGroupHit;
        runnerOut = inGroupHit.runner;
      } else {
        const any = rosterByName.get(rawLower);
        if (any) {
          if ((any.grupos || []).length === 1) {
            const gEntry = findGroupEntry(any.grupos[0]);
            if (!gEntry) {
              addError(`El grupo «${any.grupos[0]}» de Corredores no está en la pestaña Grupos.`, rawRunner, rawSplit);
              return;
            }
            rInfo = any;
            runnerOut = any.runner;
            destOut = gEntry.nombre;
            destKey = clean(destOut).toLowerCase();
          } else {
            const where = any.gruposTitulo.length ? any.gruposTitulo.join(", ") : "varios grupos";
            addError(
              `«${any.runner}» está en varios grupos en Corredores (${where}): indica en «grupo» en cuál se guarda esta fila.`,
              rawRunner,
              rawSplit,
              groupOut,
            );
            return;
          }
        }
      }
      if (!rInfo) {
        addError(`«${rawRunner}» no está en la pestaña Corredores (revisa el nombre o los apodos).`, rawRunner, rawSplit);
        return;
      }
    }

    // Invitado de otro grupo: se guarda en SU grupo (el de Corredores), no en el de la prueba.
    // Así su ficha y su ocultación (si es oculto) siguen siendo las suyas.
    if (!isNew && destKey !== groupKey) {
      const wk = `${destKey}|${runnerOut.toLowerCase()}`;
      if (!warnedGuests.has(wk)) {
        warnedGuests.add(wk);
        const where = rInfo.gruposTitulo.length ? rInfo.gruposTitulo.join(", ") : "otro grupo";
        if (inSelectedGroup(rInfo)) {
          addWarning(`«${runnerOut}» se guardará en su grupo, ${destOut}, no en ${groupOut}.`, runnerOut, "", destOut);
        } else {
          addWarning(
            `«${runnerOut}» no está en ${groupOut} según Corredores (está en ${where}): se guardará en su grupo, ${destOut}.`,
            runnerOut,
            "",
            destOut,
          );
        }
        if (rInfo.oculto) {
          addWarning(
            `«${runnerOut}» figura como oculto en Corredores: se guardará en su grupo, ${destOut}, y seguirá oculto en la web pública.`,
            runnerOut,
            "",
            destOut,
          );
        }
      }
    }

    const splitCanon = canonicalSplit(rawSplit);
    const seriesNumber = /^Serie ([1-9]\d*)$/.test(splitCanon) ? Number(splitCanon.slice(6)) : 0;
    const splitOk = is5k ? splitCanon === "2.5K" || splitCanon === "5K" : seriesNumber >= 1 && seriesNumber <= SERIES_MAX;
    if (!splitOk) {
      addError(
        is5k
          ? `Parcial «${rawSplit}» no válido para Test 5K (usa 2.5K o 5K).`
          : `Serie «${rawSplit}» no válida (usa Serie 1 … Serie ${SERIES_MAX}).`,
        runnerOut,
        rawSplit,
        destOut,
      );
      return;
    }

    // La serie/parcial existe aunque el tiempo falle: sirve para comprobar huecos.
    const rKey = runnerOut.toLowerCase();
    const idKey = `${destKey}|${rKey}`;
    if (!declaredByRunner.has(idKey)) declaredByRunner.set(idKey, { runner: runnerOut, grupo: destOut, splits: new Map() });
    declaredByRunner.get(idKey).splits.set(splitCanon, rawTime);

    const submitKey = `${idKey}|${splitCanon}`;
    if (seenSubmit.has(submitKey)) {
      addError(`Fila repetida en el formulario: ${runnerOut} · ${splitCanon}.`, runnerOut, splitCanon, destOut);
      return;
    }
    seenSubmit.add(submitKey);

    const parsed = parseFlexibleTime(rawTime);
    if (parsed.problem === "formato") {
      addError(`${runnerOut} · ${splitCanon}: tiempo «${rawTime}» no válido (usa m:ss, por ejemplo 4:26).`, runnerOut, splitCanon, destOut);
      return;
    }
    if (parsed.problem === "segundos") {
      addError(`${runnerOut} · ${splitCanon}: los segundos de «${rawTime}» deben estar entre 00 y 59.`, runnerOut, splitCanon, destOut);
      return;
    }
    const range = is5k ? (splitCanon === "2.5K" ? HALF_5K_TIME_RANGE : FULL_5K_TIME_RANGE) : SERIES_TIME_RANGE;
    if (parsed.seconds < range.min || parsed.seconds > range.max) {
      addError(
        `${runnerOut} · ${splitCanon}: ${fmtSheetTime(parsed.seconds)} está fuera de un rango plausible (entre ${range.label}).`,
        runnerOut,
        splitCanon,
        destOut,
      );
      return;
    }

    const existingKey = resultKeyOf(season, quarterOut, monthOut, destOut, runnerOut, eventOut, splitCanon);
    if (data.existingResults && data.existingResults.has(existingKey)) {
      addError(
        `Ya existe en Resultados: ${runnerOut} · ${splitCanon} (${data.existingResults.get(existingKey)}). No se puede duplicar.`,
        runnerOut,
        splitCanon,
        destOut,
      );
      return;
    }

    // Si hay un error global (grupo/prueba/trimestre/mes/temporada), no se generan filas.
    if (!groupEntry || !eventEntry || !quarterNorm || !monthName || !/^\d{4}\/\d{4}$/.test(season)) return;
    // Orden: primero la plantilla del grupo, después invitados (orden de Corredores)
    // y al final los corredores nuevos (orden en que se escribieron).
    const runnerOrder =
      destKey === groupKey && groupOrder.has(rKey)
        ? groupOrder.get(rKey)
        : rInfo
          ? 50000 + (rosterByGroup.has(`${destKey}|${rKey}`) ? rosterByGroup.get(`${destKey}|${rKey}`).order : rInfo.order)
          : 100000 + newRunners.get(rKey).order;
    valid.push({
      runner: runnerOut,
      grupo: destOut,
      idKey,
      order: runnerOrder,
      split: splitCanon,
      splitIdx: is5k ? (splitCanon === "2.5K" ? 0 : 1) : seriesNumber - 1,
      seconds: parsed.seconds,
      time: fmtSheetTime(parsed.seconds),
    });
  });

  // Huecos, mínimo de series y 5K obligatorio en Test 5K.
  for (const info of declaredByRunner.values()) {
    if (is5k) {
      if (!info.splits.has("5K")) {
        addError(
          `${info.runner}: falta el parcial de 5K (un Test 5K necesita el 5K; el 2.5K solo es opcional si no se tomó).`,
          info.runner,
          "",
          info.grupo,
        );
      }
      continue;
    }
    const numbers = [...info.splits.keys()].map((s) => Number(s.slice(6))).sort((a, b) => a - b);
    const missing = [];
    for (let n = 1; n <= numbers[numbers.length - 1]; n++) {
      if (!numbers.includes(n)) missing.push(n);
    }
    if (missing.length) {
      addError(
        `${info.runner}: faltan series por rellenar (${missing.map((n) => `Serie ${n}`).join(", ")}). No puede haber huecos.`,
        info.runner,
        "",
        info.grupo,
      );
    } else if (numbers.length < 2) {
      addError(`${info.runner}: solo hay una serie; un test de series necesita al menos 2 series.`, info.runner, "", info.grupo);
    }
  }

  if (!rows.length) addWarning("No hay tiempos para validar.");

  valid.sort((a, b) => a.order - b.order || a.splitIdx - b.splitIdx);
  const filas = valid.map((v) => [season, quarterOut, monthOut, v.grupo, v.runner, eventOut, v.split, v.time]);
  const valida = errors.length === 0 && filas.length > 0;
  const tsv = valida ? filas.map((f) => f.join("\t")).join("\n") : "";

  const validById = new Map();
  for (const v of valid) {
    const key = `${clean(v.grupo).toLowerCase()}|${v.runner.toLowerCase()}`;
    if (!validById.has(key)) validById.set(key, { nombre: v.runner, grupo: v.grupo, list: [] });
    validById.get(key).list.push({ split: v.split, seconds: v.seconds, time: v.time });
  }
  const porCorredor = [...validById.values()].map((entry) => {
    const sorted = entry.list.slice().sort((a, b) => splitOrder(a.split) - splitOrder(b.split));
    return {
      nombre: entry.nombre,
      grupo: entry.grupo,
      series: sorted.map((s) => ({ serie: s.split, tiempo: s.time })),
      patron: is5k ? null : seriesPatternOf(sorted),
    };
  });
  const patrones = is5k ? null : summarizeSeriesPatterns(porCorredor.map((p) => ({ seriesPattern: p.patron })));
  const present = new Set(
    valid.filter((v) => clean(v.grupo).toLowerCase() === groupKey).map((v) => v.runner.toLowerCase()),
  );
  const sinTiempos = groupRunners.filter((n) => !present.has(n.toLowerCase()));
  const destinoGrupos = [];
  for (const v of valid) {
    if (!destinoGrupos.includes(v.grupo)) destinoGrupos.push(v.grupo);
  }

  return {
    ok: true,
    valida,
    errores: errors,
    avisos: warnings,
    filas,
    tsv,
    destino: {
      temporada: season,
      trimestre: quarterOut,
      mes: monthOut,
      grupo: groupOut,
      grupos: destinoGrupos,
      prueba: eventOut,
      tipo: is5k ? "5k" : "series",
    },
    resumen: {
      corredores: validById.size,
      filas: filas.length,
      esTest5K: is5k,
      patronesDeSeries: patrones,
    },
    porCorredor,
    sinTiempos,
  };
}

// ---------------------------------------------------------------------------
// Pestaña «Nueva prueba»: leer la foto del papel (Gemini con visión) y guardar
// las filas en Resultados a través del Apps Script del club (opcional).
// ---------------------------------------------------------------------------

// Únicos alias de nombre que se aceptan al emparejar lo escrito en el papel.
// El resto (Maite≠Mayte, Javi≠Javier, Dani≠David, las dos Marías...) se empareja
// solo con el nombre oficial exacto (sin distinguir mayúsculas ni tildes); si no
// coincide, la fila se queda sin asignar para que el entrenador elija a mano.
const PAPER_NAME_ALIASES = { marga: ["Margarita"] };

function personKey(name) {
  return stripAccents(clean(name)).toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function groupRosterOf(data, groupOut) {
  const gKey = clean(groupOut).toLowerCase();
  return (data.fullRoster || [])
    .filter((r) => (r.grupos || []).some((g) => clean(g).toLowerCase() === gKey))
    .map((r) => ({ nombre: r.nombre, oculto: r.oculto === true }));
}

function matchPaperRunner(nombrePapel, groupRoster, fullRoster) {
  const key = personKey(nombrePapel);
  if (!key) return { nombre: "", sugerencias: [], fuera: [] };
  const inGroup = (name) => groupRoster.some((r) => personKey(r.nombre) === personKey(name));
  const pick = (name) => {
    const hit = groupRoster.find((r) => personKey(r.nombre) === personKey(name));
    return hit ? hit.nombre : "";
  };
  // 1) Nombre oficial exacto (sin mayúsculas ni tildes) dentro del grupo elegido.
  const exact = groupRoster.find((r) => personKey(r.nombre) === key);
  if (exact) return { nombre: exact.nombre, sugerencias: [], fuera: [] };
  // 2) Alias permitidos (Marga = Margarita), solo si esa persona está en el grupo.
  for (const target of PAPER_NAME_ALIASES[key] || []) {
    if (inGroup(target)) return { nombre: pick(target), sugerencias: [], fuera: [] };
  }
  // 3) Sugerencias para el desplegable (nunca se asignan solas).
  const scored = [];
  groupRoster.forEach((r, order) => {
    const official = personKey(r.nombre);
    if (!official) return;
    const dist = editDistance(key, official);
    const threshold = key.length <= 4 ? 1 : 2;
    const prefix = key.length >= 4 && (official.startsWith(key) || key.startsWith(official) || official.split(" ")[0] === key);
    if (dist <= threshold || prefix) scored.push({ nombre: r.nombre, dist, order });
  });
  scored.sort((a, b) => a.dist - b.dist || a.order - b.order);
  const sugerencias = [];
  for (const s of scored) {
    if (sugerencias.length >= 5) break;
    if (!sugerencias.includes(s.nombre)) sugerencias.push(s.nombre);
  }
  // 4) ¿Existe ese nombre exacto en otro grupo? Se avisa y no se asigna: el entrenador
  //    decide si es un invitado puntual (se guardará en SU grupo) o un corredor nuevo.
  //    Se devuelve una entrada por cada pareja nombre+grupo (puede haber varias personas
  //    con el mismo nombre en grupos distintos).
  const fuera = [];
  for (const r of fullRoster || []) {
    if (personKey(r.nombre) !== key) continue;
    const titles = r.gruposTitulo || (r.grupos || []).map((g) => groupTitle(g));
    (r.grupos || []).forEach((g, i) => {
      fuera.push({
        nombre: r.nombre,
        grupo: g,
        grupoTitulo: titles[i] || groupTitle(g),
        grupos: titles.slice(0, 3),
        oculto: r.oculto === true,
      });
    });
  }
  return { nombre: "", sugerencias, fuera };
}

function parseImageDataUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const m = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp|heic|heif));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) throw new HttpError(400, "La foto no es una imagen válida (usa JPG, PNG o WebP).");
  const mime = m[1].toLowerCase() === "image/jpg" ? "image/jpeg" : m[1].toLowerCase();
  const data = m[2].replace(/\s+/g, "");
  if (data.length < MIN_IMAGE_BASE64_LENGTH) throw new HttpError(400, "La foto está vacía o es demasiado pequeña.");
  if (data.length > MAX_IMAGE_BASE64_LENGTH) throw new HttpError(413, "La foto es demasiado grande. Prueba con una foto algo más pequeña.");
  return { mimeType: mime, data };
}

function buildPaperPrompt(eventOut, is5k) {
  const lines = [];
  lines.push("Transcribe esta foto de una hoja manuscrita con los tiempos de una prueba de running del club Runners Madrid Río.");
  lines.push("");
  lines.push(`Prueba elegida: ${eventOut}.`);
  if (is5k) {
    lines.push('Formato Test 5K: cada corredor puede tener dos parciales en este orden: 2.5K y 5K. En "series" devuelve siempre dos elementos: el primero es el parcial de 2.5K (vacío "" si no está escrito) y el segundo es el 5K. Si solo hay un tiempo escrito por corredor, ponlo en el segundo elemento (5K) y deja el primero vacío.');
  } else {
    lines.push(`Formato series: cada corredor tiene hasta ${SERIES_MAX} tiempos en orden (Serie 1, Serie 2, ...). En "series" devuelve los tiempos en el orden en que aparecen, de la primera serie a la última escrita. No rellenes series que no estén escritas: si un corredor tiene menos, devuelve solo las que haya; si hay un hueco en medio, usa "".`);
  }
  lines.push("");
  lines.push("Reglas importantes:");
  lines.push("- Transcribe los tiempos tal como estén escritos (por ejemplo 3:52, 4.30, 4,25). No los conviertas, no los redondees y no los inventes.");
  lines.push("- Transcribe los nombres tal como estén escritos, sin corregirlos, completarlos ni cambiarlos por otros parecidos.");
  lines.push("- No inventes corredores ni tiempos que no se vean. Si algo no se lee bien, déjalo vacío, marca \"duda\": true en ese corredor y explica brevemente en \"nota\".");
  lines.push('- "titulo": el texto de cabecera de la hoja si lo hay (fecha, grupo, prueba...). "prueba": si en la hoja se lee el nombre de la prueba, cópialo; si no, déjalo vacío.');
  lines.push('- "avisos": problemas generales de la foto (borrosa, cortada, tachones...).');
  lines.push("- Devuelve solo el JSON pedido, sin texto adicional.");
  return lines.join("\n");
}

function buildPaperResponseFormat(is5k) {
  const seriesDesc = is5k
    ? "Dos elementos: [2.5K, 5K]. Si solo hay un tiempo, el 5K va en el segundo elemento y el primero vacío."
    : `Tiempos en orden (Serie 1, Serie 2, ...), hasta ${SERIES_MAX}; cadena vacía si hay un hueco.`;
  return {
    type: "text",
    mime_type: "application/json",
    schema: {
      type: "object",
      properties: {
        titulo: { type: "string" },
        prueba: { type: "string" },
        corredores: {
          type: "array",
          items: {
            type: "object",
            properties: {
              nombre: { type: "string" },
              series: { type: "array", items: { type: "string" }, description: seriesDesc },
              duda: { type: "boolean" },
              nota: { type: "string" },
            },
            required: ["nombre", "series"],
          },
        },
        avisos: { type: "array", items: { type: "string" } },
      },
      required: ["corredores"],
    },
  };
}

function parseVisionJson(text) {
  let t = String(text || "").trim();
  if (!t) return null;
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(t);
  } catch {
    /* probamos a recortar hasta el primer objeto */
  }
  const first = t.indexOf("{");
  const last = t.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(t.slice(first, last + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function normalizePaperExtraction(parsed, ctx) {
  const avisos = [];
  const seenAvisos = new Set();
  const addAviso = (message) => {
    const t = clean(message);
    if (!t || seenAvisos.has(t)) return;
    seenAvisos.add(t);
    avisos.push(t.slice(0, 260));
  };
  if (Array.isArray(parsed.avisos)) {
    for (const a of parsed.avisos.slice(0, 8)) addAviso(a);
  }
  const titulo = clean(parsed.titulo).slice(0, 160);
  const pruebaLeida = clean(parsed.prueba).slice(0, 80);
  if (pruebaLeida) {
    const detected =
      EVENT_NAMES.find((n) => personKey(n) === personKey(pruebaLeida)) || normalizeEvent(pruebaLeida);
    if (detected && detected !== ctx.eventOut) {
      addAviso(`En el papel parece poner «${pruebaLeida}» y has elegido «${ctx.eventOut}». Comprueba que la prueba es la correcta.`);
    }
  }
  const rawRows = parsed.corredores;
  if (rawRows.length > 80) addAviso(`La IA leyó ${rawRows.length} corredores; solo se muestran los primeros 80.`);
  const seenOfficial = new Set();
  const out = [];
  for (const raw of rawRows.slice(0, 80)) {
    const row = raw && typeof raw === "object" ? raw : {};
    const nombrePapel = clean(row.nombre).replace(/\s+/g, " ").slice(0, 60);
    if (!nombrePapel) continue;
    let series = Array.isArray(row.series) ? row.series : [];
    series = series.map((x) => (typeof x === "number" ? String(x) : clean(x)).slice(0, 12));
    if (series.length === 1 && /[,;/|]/.test(series[0])) series = series[0].split(/[,;/|]/).map((x) => clean(x).slice(0, 12));
    if (ctx.is5k) {
      if (series.length === 0) series = ["", ""];
      else if (series.length === 1) series = ["", series[0]];
      else series = [series[0] || "", series[1] || ""];
    } else {
      series = series.slice(0, SERIES_MAX);
      while (series.length && !clean(series[series.length - 1])) series.pop();
    }
    if (!series.some((x) => clean(x))) {
      addAviso(`No se han leído tiempos de «${nombrePapel}»; si los hay, añádelo a mano.`);
      continue;
    }
    const match = matchPaperRunner(nombrePapel, ctx.groupRoster, ctx.fullRoster);
    const duda = row.duda === true;
    const nota = clean(row.nota).slice(0, 180);
    const entry = {
      nombrePapel,
      nombre: match.nombre,
      series,
      duda,
      nota,
      sugerencias: match.sugerencias,
    };
    if (entry.nombre) {
      const k = personKey(entry.nombre);
      if (seenOfficial.has(k)) {
        addAviso(`«${entry.nombre}» aparece más de una vez en la lectura de la foto. Revisa las filas.`);
      } else {
        seenOfficial.add(k);
      }
      if (duda) addAviso(`La IA duda al leer a «${entry.nombre}»${nota ? `: ${nota}` : "."}`);
    } else if (match.fuera.length) {
      const f = match.fuera[0];
      entry.fuera = match.fuera;
      const vistos = [];
      for (const x of match.fuera) {
        const label = (x.grupoTitulo || x.grupo || "") + (x.oculto ? " (oculto)" : "");
        if (label && !vistos.includes(label)) vistos.push(label);
      }
      addAviso(
        `«${nombrePapel}» no está en ${ctx.groupOut}; en Corredores «${f.nombre}» está en ${vistos.join(", ") || "otro grupo"}. Si vino con otro grupo, elige su nombre y su grupo en «Otros grupos» de la lista (se guardará en su grupo); si es alguien nuevo, elige «Nuevo corredor».`
      );
    }
    out.push(entry);
  }
  if (!out.length) {
    addAviso("No se han reconocido corredores con tiempos en la foto. Prueba con una foto más nítida, con buena luz y la hoja entera.");
  }
  return { titulo, pruebaLeida, corredores: out, avisos, leidos: out.length };
}

async function leerPapel(data, body, env) {
  const groupInput = clean(body.group);
  const eventInput = clean(body.event);
  if (!groupInput || !eventInput) throw new HttpError(400, "Elige el grupo y la prueba antes de subir la foto.");
  if (groupInput.length > 100 || eventInput.length > 60) throw new HttpError(400, "Algún dato de la prueba es demasiado largo.");
  const groups = officialGroups(data);
  const groupEntry =
    groups.find((g) => clean(g.nombre).toLowerCase() === groupInput.toLowerCase()) ||
    groups.find((g) => clean(g.titulo || groupTitle(g.nombre)).toLowerCase() === groupInput.toLowerCase());
  if (!groupEntry) throw new HttpError(400, `El grupo «${groupInput}» no está en la pestaña Grupos.`);
  const groupOut = groupEntry.nombre;
  const events = data.pruebas && data.pruebas.length ? data.pruebas : parsePruebasTab([]);
  const eventEntry =
    events.find((p) => p.nombre.toLowerCase() === eventInput.toLowerCase()) ||
    events.find((p) => normalizeEvent(p.nombre).toLowerCase() === normalizeEvent(eventInput).toLowerCase());
  if (!eventEntry) throw new HttpError(400, `La prueba «${eventInput}» no está en la pestaña Pruebas.`);
  const eventOut = eventEntry.nombre;
  if (!eventEntry.soportada || !EVENT_NAMES.includes(eventOut) || eventEntry.activa === false) {
    throw new HttpError(400, `La prueba «${eventOut}» todavía no está soportada por la web ni por el análisis (solo ${EVENT_NAMES.join(", ")}).`);
  }
  const image = parseImageDataUrl(body.image);
  const is5k = eventOut === "Test 5K";
  const groupRoster = groupRosterOf(data, groupOut);
  if (!groupRoster.length) throw new HttpError(400, `No hay corredores en la plantilla (pestaña Corredores) para ${groupOut}.`);
  const generated = await callGeminiVision(
    buildPaperPrompt(eventOut, is5k),
    image.data,
    image.mimeType,
    buildPaperResponseFormat(is5k).schema,
    env
  );
  if (generated.status !== 200) throw new HttpError(generated.status, generated.body.error);
  const parsed = parseVisionJson(generated.body.text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.corredores)) {
    throw new HttpError(502, "La IA no devolvió una lectura válida de la foto. Prueba con otra foto más nítida.");
  }
  const out = normalizePaperExtraction(parsed, {
    groupOut,
    eventOut,
    is5k,
    groupRoster,
    fullRoster: data.fullRoster || [],
  });
  return {
    ok: true,
    grupo: groupOut,
    prueba: eventOut,
    tipo: is5k ? "5k" : "series",
    titulo: out.titulo,
    pruebaLeida: out.pruebaLeida,
    corredores: out.corredores,
    avisos: out.avisos,
    leidos: out.leidos,
  };
}

// Configuración del guardado directo en la hoja (Apps Script).
const SHEETS_APPEND_URL_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec(?:\?.*)?$/;

function sheetsAppendConfig(env) {
  const url = env && typeof env.SHEETS_APPEND_URL === "string" ? env.SHEETS_APPEND_URL.trim() : "";
  const token = env && typeof env.SHEETS_APPEND_TOKEN === "string" ? env.SHEETS_APPEND_TOKEN.trim() : "";
  const configured = SHEETS_APPEND_URL_RE.test(url) && token.length >= 16;
  return { url, token, configured };
}

async function guardarPrueba(env, body) {
  const cfg = sheetsAppendConfig(env);
  if (!cfg.configured) {
    throw new HttpError(
      409,
      "Guardar en la hoja no está configurado en el Worker. Añade los secretos SHEETS_APPEND_URL y SHEETS_APPEND_TOKEN (mira COMO-ACTIVAR-ANALISIS-IA.md) o usa «Copiar filas».",
      "GUARDAR_NO_CONFIGURADO"
    );
  }
  // Lectura fresca de la hoja para no colar duplicados que se acaben de guardar.
  const data = await getSheetData(env, { fresh: true });
  const result = validateNewTest(data, body);
  if (!result.valida) {
    const first = result.errores && result.errores[0] && result.errores[0].mensaje ? ` (${result.errores[0].mensaje})` : "";
    throw new HttpError(409, `Los tiempos todavía tienen errores${first}. Corrígelos y vuelve a intentarlo.`);
  }
  let response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SHEET_APPEND_TIMEOUT_MS);
  try {
    response = await fetch(cfg.url, {
      method: "POST",
      // text/plain evita problemas de preflight con Apps Script; el cuerpo sigue siendo JSON.
      headers: { "Content-Type": "text/plain;charset=utf-8", Accept: "application/json" },
      body: JSON.stringify({ token: cfg.token, sheet: "Resultados", filas: result.filas }),
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (err) {
    console.error("rmr-club-ia guardar-prueba fetch error:", err && err.message ? err.message : err);
    throw new HttpError(
      502,
      "No se pudo conectar con el guardado de la hoja (Apps Script). Comprueba SHEETS_APPEND_URL e inténtalo de nuevo, o usa «Copiar filas»."
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let out = null;
  try {
    out = JSON.parse(text);
  } catch {
    out = null;
  }
  if (!response.ok || !out || out.ok !== true) {
    const detail =
      out && typeof out.error === "string" && out.error
        ? out.error
        : `Apps Script respondió HTTP ${response.status}${out ? "" : " sin JSON válido"}. Revisa que el Web App esté desplegado con acceso «Cualquier persona» y que la URL acabe en /exec.`;
    throw new HttpError(502, `No se pudo guardar en la hoja: ${detail} Prueba «Copiar filas» o inténtalo de nuevo.`);
  }
  // La hoja ya tiene las filas: la próxima lectura debe ser fresca.
  sheetCache = { data: null, at: 0, sheetId: "" };
  const added = Number.isFinite(Number(out.added)) ? Number(out.added) : result.filas.length;
  const skipped = Number.isFinite(Number(out.skipped)) ? Number(out.skipped) : 0;
  const total = Number.isFinite(Number(out.total)) ? Number(out.total) : result.filas.length;
  return {
    ok: true,
    guardadas: added,
    omitidas: skipped,
    total,
    filas: result.filas.length,
    corredores: result.resumen.corredores,
    destino: result.destino,
    avisos: result.avisos,
    mensaje:
      skipped > 0
        ? `Se guardaron ${added} filas en la hoja; ${skipped} ya estaban y no se duplicaron.`
        : `Se guardaron ${added} filas en la hoja.`,
  };
}

// ---------------------------------------------------------------------------
// Estadísticas: corredor (solo sus propios datos; sin comparaciones)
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
  const groupInputTitle = groupTitle(group);
  const mine = visible.filter(
    (r) => r.runner === runner && (r.group === group || groupTitle(r.group) === groupInputTitle),
  );
  if (!mine.length) throw new HttpError(404, "No hay registros para ese corredor en la temporada.");

  const label = groupTitle(mine[0].group);
  const tests = listTests(visible);
  const pruebas = [];
  const usedKeys = new Set();

  for (const t of tests) {
    const rows = mine.filter((r) => r.month === t.month && r.event === t.event);
    if (!rows.length) continue;
    const dist = DISTANCES[t.event];
    const item = { prueba: testLabel(t), mes: t.month, trimestre: rows[0].quarter || "" };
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
      item.patronDeSeries = seriesPatternOf(rows);
    }

    usedKeys.add(`${t.month}|${t.event}`);
    pruebas.push({ item, pace, eq5k, key: `${t.month}|${t.event}`, tipo: item.tipo });
  }

  if (!pruebas.length) throw new HttpError(404, "No hay marcas válidas para ese corredor.");

  // Variación frente a la prueba anterior del mismo tipo (series con series; Test 5K con Test 5K)
  const lastByType = {};
  for (const p of pruebas) {
    const prev = lastByType[p.tipo];
    p.item.variacionVsAnteriorMismoTipo = prev
      ? {
          pruebaAnterior: prev.item.prueba,
          variacionRitmoEquivalente5KSegundosKm: round1(p.eq5k - prev.eq5k),
        }
      : null;
    lastByType[p.tipo] = p;
  }

  // Resumen por trimestre (trimestre a trimestre; nunca mezcla tipos de prueba)
  const quarterMap = new Map();
  for (const p of pruebas) {
    const q = p.item.trimestre || "Trimestre sin indicar";
    if (!quarterMap.has(q)) quarterMap.set(q, []);
    quarterMap.get(q).push(p);
  }
  const quarterNames = [...quarterMap.keys()].sort((a, b) => quarterOrder(a) - quarterOrder(b));
  const trimestres = [];
  let prevQuarter = null;
  for (const q of quarterNames) {
    const list = quarterMap.get(q);
    const ev = evolutionByType(list.map((p) => ({ label: p.item.prueba, tipo: p.tipo, eq5k: p.eq5k })));
    trimestres.push({
      trimestre: q,
      pruebasRealizadas: list.length,
      pruebas: list.map((p) => p.item.prueba),
      mediaRitmoEquivalente5K: formatMeanPaces(ev),
      evolucionDentroDelTrimestre: { series: ev.series, test5K: ev.test5K },
      respectoTrimestreAnterior: compareWithPreviousQuarter(prevQuarter, ev, prevQuarter ? prevQuarter.trimestre : ""),
    });
    prevQuarter = { trimestre: q, meanSeries: ev.meanSeries, meanTest5K: ev.meanTest5K };
  }

  const missing = tests.filter((t) => !usedKeys.has(`${t.month}|${t.event}`)).map((t) => testLabel(t));
  const allEv = evolutionByType(pruebas.map((p) => ({ label: p.item.prueba, tipo: p.tipo, eq5k: p.eq5k })));

  return {
    nota: "Datos solo de este corredor: no hay comparaciones con otros corredores ni con medias de grupo. Las variaciones se miden sobre el ritmo equivalente 5K (estimación de Riegel a partir de la distancia de cada prueba); un valor negativo indica mejora (menos segundos por kilómetro). Las series se resumen por la media de sus series y el Test 5K por su mejor 5K, igual que en la web. La comparación principal es entre pruebas del mismo tipo (series con series; Test 5K con Test 5K) y entre trimestres. Criterio del entrenador en las series: ir de menos a más (últimas repeticiones más rápidas que las primeras); no se busca clavar el mismo tiempo desde la primera repetición. En patronDeSeries, variacionPrimeraAUltimaSegundos positivo = la última fue más rápida que la primera; ultimaEsLaMejor indica si la última fue la mejor serie, bacheFinal = true si tocó su mejor tiempo antes de la última y terminó más lento, y progresionLimpia = true si cada serie fue más rápida que la anterior.",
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
      porcentajeParticipacion: tests.length ? Math.round((pruebas.length / tests.length) * 100) : 0,
      pruebasNoRealizadas: missing,
      trimestresConDatos: quarterNames.filter((q) => quarterOrder(q) < 9),
      hayDatosDeMasDeUnTrimestre: trimestres.length >= 2,
    },
    resumen: {
      evolucionPorTipo: {
        series: allEv.series,
        test5K: allEv.test5K,
      },
      variacionEntreTrimestres:
        trimestres.length >= 2
          ? {
              desde: trimestres[0].trimestre,
              hasta: trimestres[trimestres.length - 1].trimestre,
              series: trimestres[trimestres.length - 1].respectoTrimestreAnterior
                ? trimestres[trimestres.length - 1].respectoTrimestreAnterior.series
                : null,
              test5K: trimestres[trimestres.length - 1].respectoTrimestreAnterior
                ? trimestres[trimestres.length - 1].respectoTrimestreAnterior.test5K
                : null,
            }
          : null,
    },
    trimestres,
    pruebas: pruebas.map((p) => p.item),
  };
}

// ---------------------------------------------------------------------------
// Estadísticas: prueba del club (crónica e informe) y grupo
// ---------------------------------------------------------------------------

function findPrevComparableTest(tests, current) {
  const currentIs5K = current.event === "Test 5K";
  for (let i = tests.length - 1; i >= 0; i--) {
    const t = tests[i];
    if (monthOrder(t.month) > monthOrder(current.month)) continue;
    if (t.key === current.key) continue;
    if ((t.event === "Test 5K") !== currentIs5K) continue;
    // dentro de un mismo mes solo vale una prueba anterior en el orden de eventos
    if (t.month === current.month && (EVENT_ORDER[t.event] ?? 99) >= (EVENT_ORDER[current.event] ?? 99)) continue;
    return t;
  }
  return null;
}

// Evolución por tipo de prueba (series con series; Test 5K con Test 5K).
// list: [{ label, tipo: "Series" | "Test 5K", eq5k }]
function evolutionByType(list) {
  const series = list.filter((x) => x.tipo === "Series");
  const test5K = list.filter((x) => x.tipo === "Test 5K");
  const span = (arr) =>
    arr.length >= 2
      ? {
          desde: arr[0].label,
          hasta: arr[arr.length - 1].label,
          pruebas: arr.length,
          variacionRitmoEquivalente5KSegundosKm: round1(arr[arr.length - 1].eq5k - arr[0].eq5k),
        }
      : null;
  return {
    series: span(series),
    test5K: span(test5K),
    meanSeries: series.length ? mean(series.map((x) => x.eq5k)) : null,
    meanTest5K: test5K.length ? mean(test5K.map((x) => x.eq5k)) : null,
  };
}

function formatMeanPaces(ev) {
  return {
    series: ev.meanSeries === null ? null : fmtPace(ev.meanSeries),
    test5K: ev.meanTest5K === null ? null : fmtPace(ev.meanTest5K),
  };
}

function compareWithPreviousQuarter(prevQuarter, ev, previousTrimestre) {
  if (!prevQuarter) return null;
  const build = (meanNow, meanPrev) =>
    meanNow !== null && meanPrev !== null
      ? {
          trimestreAnterior: previousTrimestre,
          variacionRitmoEquivalente5KSegundosKm: round1(meanNow - meanPrev),
        }
      : null;
  return {
    series: build(ev.meanSeries, prevQuarter.meanSeries),
    test5K: build(ev.meanTest5K, prevQuarter.meanTest5K),
  };
}

// Agrupa una serie de pruebas (con label, tipo, trimestre, eq5k) por trimestre.
function summarizeQuarters(serie) {
  const qMap = new Map();
  for (const s of serie) {
    const q = s.trimestre || "Trimestre sin indicar";
    if (!qMap.has(q)) qMap.set(q, []);
    qMap.get(q).push(s);
  }
  const trimestres = [];
  let prevQuarter = null;
  for (const q of [...qMap.keys()].sort((a, b) => quarterOrder(a) - quarterOrder(b))) {
    const list = qMap.get(q);
    const ev = evolutionByType(list);
    trimestres.push({
      trimestre: q,
      pruebasRealizadas: list.length,
      pruebas: list.map((s) => s.label),
      mediaRitmoEquivalente5K: formatMeanPaces(ev),
      evolucionDentroDelTrimestre: { series: ev.series, test5K: ev.test5K },
      respectoTrimestreAnterior: compareWithPreviousQuarter(prevQuarter, ev, prevQuarter ? prevQuarter.trimestre : ""),
    });
    prevQuarter = { trimestre: q, meanSeries: ev.meanSeries, meanTest5K: ev.meanTest5K };
  }
  return trimestres;
}

// Evolución de las medias del club en la temporada hasta la prueba indicada (sin nombres)
function buildClubEvolution(visible, tests, current) {
  const idx = tests.findIndex((t) => t.key === current.key);
  const hasta = tests.slice(0, idx + 1);
  const serie = [];
  for (const t of hasta) {
    const res = computeTestResults(visible, t.month, t.event);
    if (!res || !res.results.length) continue;
    const prev = findPrevComparableTest(tests, t);
    const prevRes = prev ? computeTestResults(visible, prev.month, prev.event) : null;
    serie.push({
      label: testLabel(t),
      tipo: t.event === "Test 5K" ? "Test 5K" : "Series",
      trimestre: res.results[0].quarter || "Trimestre sin indicar",
      eq5k: mean(res.results.map((r) => r.eq5k)),
      participantes: res.results.length,
      ritmoMedio: fmtPace(mean(res.results.map((r) => r.pace))),
      prev: prevRes && prevRes.results.length
        ? { label: testLabel(prev), eq: mean(prevRes.results.map((r) => r.eq5k)) }
        : null,
    });
  }

  const porPrueba = serie.map((s) => ({
    prueba: s.label,
    trimestre: s.trimestre,
    participantes: s.participantes,
    ritmoMedio: s.ritmoMedio,
    ritmoEquivalente5KMedio: fmtPace(s.eq5k),
    variacionVsAnteriorMismoTipo: s.prev
      ? { pruebaAnterior: s.prev.label, variacionRitmoEquivalente5KSegundosKm: round1(s.eq5k - s.prev.eq) }
      : null,
  }));

  return { porPrueba, trimestres: summarizeQuarters(serie) };
}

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
  const trimestre = results[0].quarter || "";

  // Prueba anterior comparable dentro de la temporada: la última del mismo tipo
  // (Test 5K con Test 5K; series con series). Así no se compara un 5K con unas series.
  const prevTest = findPrevComparableTest(tests, current);
  const prevResults = prevTest ? computeTestResults(visible, prevTest.month, prevTest.event) : null;

  let pruebaAnterior = null;
  let progreso = null;
  if (prevTest && prevResults && prevResults.results.length) {
    const prevAvgEq5k = mean(prevResults.results.map((r) => r.eq5k));
    pruebaAnterior = {
      prueba: testLabel(prevTest),
      participantes: prevResults.results.length,
      ritmoMedio: fmtPace(mean(prevResults.results.map((r) => r.pace))),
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

  const evolucionDelClub = buildClubEvolution(visible, tests, current);

  const prueba = {
    mes: current.month,
    prueba: current.event,
    distanciaMetros: dist,
    temporada: data.season,
    trimestre,
  };
  const mediaPrueba = {
    tiempoMedio: fmtTime(avgTime),
    ritmoMedio: fmtPace(avgPace),
    ritmoEquivalente5KMedio: fmtPace(avgEq5k),
  };

  if (tipo === "cronica") {
    // La crónica es un texto colectivo: va sin nombres, sin grupos y sin rankings.
    return {
      nota: "Datos agregados del club, sin nombres propios ni grupos concretos: la crónica debe hablar del conjunto. Las variaciones de progreso se miden sobre el ritmo equivalente 5K (estimación de Riegel); un valor negativo indica mejora. No menciones a corredores concretos, ausencias ni retrocesos.",
      meta: {
        tipo,
        titulo: `${current.month} · ${current.event}`,
        subtitulo: "Crónica para el grupo de WhatsApp",
        participantes: results.length,
      },
      prueba,
      participantes: results.length,
      mediaPrueba,
      pruebaAnterior,
      progresoVsPruebaAnterior: progreso
        ? {
            corredoresComparables: progreso.corredoresComparables,
            nuevosEnEstaPrueba: progreso.nuevosEnEstaPrueba,
            cuantosMejoran: progreso.cuantosMejoran,
            cuantosEmpeoran: progreso.cuantosEmpeoran,
            cuantosSinCambioRelevante: progreso.cuantosSinCambioRelevante,
            variacionMediaRitmoEquivalente5KSegundosKm: progreso.variacionMediaRitmoEquivalente5KSegundosKm,
          }
        : null,
      evolucionDelClub,
    };
  }

  // Informe general para el entrenador: incluye grupos (sin ranking) y nombres de apoyo.
  const groupMap = new Map();
  for (const r of results) {
    if (!groupMap.has(r.groupTitle)) groupMap.set(r.groupTitle, []);
    groupMap.get(r.groupTitle).push(r);
  }
  const porGrupo = [...groupMap.entries()]
    .map(([grupo, list]) => {
      const listEq = mean(list.map((r) => r.eq5k));
      const prevList = prevResults ? prevResults.results.filter((r) => r.groupTitle === grupo) : [];
      const prevEq = prevList.length ? mean(prevList.map((r) => r.eq5k)) : null;
      return {
        grupo,
        participantes: list.length,
        tiempoMedio: fmtTime(mean(list.map((r) => r.seconds))),
        ritmoMedio: fmtPace(mean(list.map((r) => r.pace))),
        ritmoEquivalente5KMedio: fmtPace(listEq),
        variacionVsPruebaAnteriorMismoTipo: prevEq === null ? null : round1(listEq - prevEq),
        pruebaAnteriorDelGrupo: prevEq === null ? null : testLabel(prevTest),
        patronDeSeries: summarizeSeriesPatterns(list),
      };
    })
    .sort((a, b) => naturalGroupCompare(a.grupo, b.grupo));

  const participantNames = new Set(results.map((r) => r.runner));
  const missing = data.roster.filter((r) => !participantNames.has(r.nombre));

  return {
    nota: "Las variaciones de progreso se miden sobre el ritmo equivalente 5K (estimación de Riegel); un valor negativo indica mejora. Las series de cada corredor se resumen por la media de sus series y el Test 5K por su mejor 5K, igual que en la web. Los grupos van en orden natural, sin ranking. Criterio del entrenador en las series: ir de menos a más (últimas repeticiones más rápidas que las primeras); no se busca clavar el mismo tiempo desde la primera repetición. En patronDeSeriesDelClub y en el patronDeSeries de cada grupo, mediaVariacionPrimeraAUltimaSegundos positivo = de media la última serie fue más rápida que la primera; deMenosAMasConUltimaComoMejor cuenta a quienes mejoran de primera a última y además tienen la última como la mejor; conBacheFinal cuenta a quienes tocaron su mejor tiempo antes de la última; progresionLimpia cuenta a quienes bajaron el tiempo en cada serie.",
    meta: {
      tipo,
      titulo: `${current.month} · ${current.event}`,
      subtitulo: "Informe para el entrenador",
      participantes: results.length,
    },
    prueba,
    participantes: results.length,
    mediaPrueba,
    porGrupo,
    pruebaAnterior,
    progresoVsPruebaAnterior: progreso,
    patronDeSeriesDelClub: summarizeSeriesPatterns(results),
    evolucionDelClub,
    ausentes: {
      total: missing.length,
      muestra: missing.slice(0, 12).map((r) => `${r.nombre}${r.grupos.length ? ` (${r.grupos.join(", ")})` : ""}`),
    },
  };
}

function buildGroupFacts(data, body) {
  const monthRaw = clean(body.month);
  const eventRaw = normalizeEvent(clean(body.event));
  const groupRaw = clean(body.group);
  if (!monthRaw || !EVENT_NAMES.includes(eventRaw) || !groupRaw) {
    throw new HttpError(400, "Indica mes, prueba válida y grupo.");
  }
  if (groupRaw.length > 100) throw new HttpError(400, "Nombre de grupo demasiado largo.");

  const visible = data.visible;
  const tests = listTests(visible);
  const current = tests.find((t) => t.month.toLowerCase() === monthRaw.toLowerCase() && t.event === eventRaw);
  if (!current) throw new HttpError(404, "No hay datos para esa prueba.");

  // Solo grupos visibles (el Grupo 7 oculto o cualquier inventado no existe aquí).
  const allowedGroups = new Set(visible.map((r) => groupTitle(r.group)));
  const groupLabel = allowedGroups.has(groupRaw)
    ? groupRaw
    : allowedGroups.has(groupTitle(groupRaw))
      ? groupTitle(groupRaw)
      : "";
  if (!groupLabel) throw new HttpError(400, "Grupo no válido.");

  const curResults = computeTestResults(visible, current.month, current.event);
  if (!curResults || !curResults.results.length) throw new HttpError(404, "No hay marcas válidas para esa prueba.");
  const results = curResults.results.filter((r) => r.groupTitle === groupLabel);
  if (!results.length) throw new HttpError(404, "Ese grupo no tiene marcas en esa prueba.");

  const dist = curResults.dist;
  const avgTime = mean(results.map((r) => r.seconds));
  const avgPace = mean(results.map((r) => r.pace));
  const avgEq5k = mean(results.map((r) => r.eq5k));
  const trimestre = results[0].quarter || "";

  // Prueba anterior comparable del mismo grupo y del mismo tipo (series con series; 5K con 5K)
  const currentIs5K = current.event === "Test 5K";
  let prevTest = null;
  let prevList = [];
  for (let i = tests.length - 1; i >= 0; i--) {
    const t = tests[i];
    if (monthOrder(t.month) > monthOrder(current.month)) continue;
    if (t.key === current.key) continue;
    if ((t.event === "Test 5K") !== currentIs5K) continue;
    if (t.month === current.month && (EVENT_ORDER[t.event] ?? 99) >= (EVENT_ORDER[current.event] ?? 99)) continue;
    const res = computeTestResults(visible, t.month, t.event);
    if (!res) continue;
    const list = res.results.filter((r) => r.groupTitle === groupLabel);
    if (!list.length) continue;
    prevTest = t;
    prevList = list;
    break;
  }

  let pruebaAnterior = null;
  let progreso = null;
  if (prevTest && prevList.length) {
    const prevAvgEq5k = mean(prevList.map((r) => r.eq5k));
    pruebaAnterior = {
      prueba: testLabel(prevTest),
      participantes: prevList.length,
      tiempoMedio: fmtTime(mean(prevList.map((r) => r.seconds))),
      ritmoMedio: fmtPace(mean(prevList.map((r) => r.pace))),
      ritmoEquivalente5KMedio: fmtPace(prevAvgEq5k),
    };
    const prevByKey = new Map(prevList.map((r) => [r.key, r]));
    const shared = [];
    for (const r of results) {
      const p = prevByKey.get(r.key);
      if (!p) continue;
      shared.push({
        nombre: r.runner,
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
    const nuevos = results.filter((r) => !prevByKey.has(r.key)).map((r) => r.runner);
    progreso = {
      metrica: "Variación del ritmo equivalente 5K en segundos por km (negativo = mejora)",
      corredoresComparables: shared.length,
      nuevosEnEstaPrueba: nuevos.length,
      nombresNuevosEnEstaPrueba: nuevos,
      cuantosMejoran: mejoran.length,
      cuantosEmpeoran: empeoran.length,
      cuantosSinCambioRelevante: shared.length - mejoran.length - empeoran.length,
      variacionMediaRitmoEquivalente5KSegundosKm: round1(avgEq5k - prevAvgEq5k),
      mejoras: mejoran,
      retrocesos: empeoran,
    };
  }

  // Evolución del grupo en la temporada hasta la prueba actual (mismo tipo para variaciones)
  const currentIdx = tests.findIndex((t) => t.key === current.key);
  const hasta = tests.slice(0, currentIdx + 1);
  const serie = [];
  for (const t of hasta) {
    const res = computeTestResults(visible, t.month, t.event);
    if (!res || !res.results.length) continue;
    const list = res.results.filter((r) => r.groupTitle === groupLabel);
    if (!list.length) continue;
    serie.push({
      label: testLabel(t),
      tipo: t.event === "Test 5K" ? "Test 5K" : "Series",
      trimestre: list[0].quarter || "Trimestre sin indicar",
      eq5k: mean(list.map((r) => r.eq5k)),
      participantes: list.length,
      tiempoMedio: fmtTime(mean(list.map((r) => r.seconds))),
      ritmoMedio: fmtPace(mean(list.map((r) => r.pace))),
    });
  }
  const evolucionPorPrueba = [];
  const lastByType = {};
  for (const s of serie) {
    const prev = lastByType[s.tipo];
    evolucionPorPrueba.push({
      prueba: s.label,
      trimestre: s.trimestre,
      participantes: s.participantes,
      tiempoMedio: s.tiempoMedio,
      ritmoMedio: s.ritmoMedio,
      ritmoEquivalente5KMedio: fmtPace(s.eq5k),
      variacionVsAnteriorMismoTipo: prev
        ? { pruebaAnterior: prev.label, variacionRitmoEquivalente5KSegundosKm: round1(s.eq5k - prev.eq5k) }
        : null,
    });
    lastByType[s.tipo] = s;
  }
  const evolucionPorTrimestre = summarizeQuarters(serie);

  // Asistencia: miembros del grupo en la pestaña Corredores que no aparecen en esta prueba
  const present = new Set(results.map((r) => r.runner));
  const groupRoster = data.roster.filter((r) => r.grupos.includes(groupLabel));
  const ausentes = groupRoster.filter((r) => !present.has(r.nombre));
  const asistencia = {
    miembrosEnPlantilla: groupRoster.length,
    participantesEnEstaPrueba: results.length,
    noVinieron: ausentes.length,
    porcentajeParticipacion: groupRoster.length
      ? Math.round(((groupRoster.length - ausentes.length) / groupRoster.length) * 100)
      : null,
    nombresNoVinieron: ausentes.slice(0, 12).map((r) => r.nombre),
  };

  return {
    nota: "Informe interno de un solo grupo. Las variaciones se miden sobre el ritmo equivalente 5K (estimación de Riegel); un valor negativo indica mejora. La comparación principal es con la prueba anterior del mismo tipo (series con series; Test 5K con Test 5K) y entre trimestres. El objetivo es el progreso y el apoyo, no la competición ni el ranking. Criterio del entrenador en las series: ir de menos a más (últimas repeticiones más rápidas que las primeras); no se busca clavar el mismo tiempo desde la primera repetición. En patronDeSeriesDelGrupo, mediaVariacionPrimeraAUltimaSegundos positivo = de media la última serie fue más rápida que la primera; deMenosAMasConUltimaComoMejor cuenta a quienes mejoran de primera a última y además tienen la última como la mejor; conBacheFinal cuenta a quienes tocaron su mejor tiempo antes de la última; progresionLimpia cuenta a quienes bajaron el tiempo en cada serie.",
    meta: {
      tipo: "grupo",
      titulo: `${current.month} · ${current.event}`,
      subtitulo: `${groupLabel} · ${results.length} participantes`,
      grupo: groupLabel,
      participantes: results.length,
    },
    prueba: {
      mes: current.month,
      prueba: current.event,
      distanciaMetros: dist,
      temporada: data.season,
      trimestre,
    },
    grupo: { nombre: groupLabel, participantes: results.length },
    mediaGrupo: {
      tiempoMedio: fmtTime(avgTime),
      ritmoMedio: fmtPace(avgPace),
      ritmoEquivalente5KMedio: fmtPace(avgEq5k),
    },
    pruebaAnterior,
    progresoVsPruebaAnterior: progreso,
    patronDeSeriesDelGrupo: summarizeSeriesPatterns(results),
    evolucionPorPrueba,
    evolucionPorTrimestre,
    asistencia,
  };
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
        seriesPattern: seriesPatternOf(p.raw),
      };
    }
    results.push({
      key: p.key,
      runner: p.runner,
      group: p.group,
      groupTitle: groupTitle(p.group),
      quarter: p.raw[0].quarter || "",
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

function quarterOrder(quarter) {
  const m = String(quarter || "").match(/^Trimestre\s*([1-3])$/i);
  return m ? Number(m[1]) : 9;
}

function naturalGroupCompare(a, b) {
  return String(a).localeCompare(String(b), "es", { numeric: true });
}

function splitOrder(split) {
  const m = String(split).match(/(\d+)/);
  return m ? Number(m[1]) : 99;
}

// ---------------------------------------------------------------------------
// Prompts (sin lenguaje competitivo; el foco es mejorar trimestre a trimestre)
// ---------------------------------------------------------------------------

function buildPrompt(path, facts) {
  const data = JSON.stringify(facts);
  if (path === "/api/corredor") {
    return `Eres entrenador de running del club Runners Madrid Río. Escribe un análisis individual para uno de tus corredores a partir de sus propios datos de la temporada.

Enfoque:
- Esto NO es una competición entre corredores: el objetivo es que cada persona vea su progreso trimestre a trimestre y prueba a prueba respecto a sí misma.
- ${SERIES_CRITERION} En cada prueba de series, el JSON trae "patronDeSeries" (primeraSerie, ultimaSerie, variacionPrimeraAUltimaSegundos —positivo = la última fue más rápida—, tendencia, pasosMasRapidos/pasosMasLentos, mejorSerie, mejorTiempo, ultimaEsLaMejor, bacheFinal y progresionLimpia): úsalo para valorar si el corredor fue de menos a más de verdad (tendencia "de menos a más" con ultimaEsLaMejor=true y bacheFinal=false). Si lo hizo, refuérzalo. Si acaba mejor de lo que empieza pero bacheFinal=true (su mejor serie fue anterior y la última bajó), dilo con claridad y sin dramatizar: empezó bien pero no remató; sugiere guardar fuerzas para la última. Si fue "de más a menos" o "similar", coméntalo sin dramatizar y sugiere empezar más suave para acabar más fuerte.
- Usa SOLO los datos del JSON. No inventes marcas, fechas, pruebas ni nombres; si falta información, dilo con naturalidad.
- En el JSON solo están los datos de este corredor: no compares con otros corredores, no menciones rankings, podios, puestos ni medias del grupo. Prohibido hablar de "los demás" o de competir.
- Español de España, tono cercano, motivador y honesto. Habla directamente al corredor ("has...", "tu...").

Estructura y estilo:
- Un titular breve en **negrita** y después 4 secciones con encabezados en **negrita**: **Tu evolución**, **Puntos fuertes**, **A mejorar** y **Próximas semanas**. Párrafos cortos y listas con guiones ("- ") donde ayude.
- En "Tu evolución", organiza el comentario por trimestres ("trimestres") si hay más de uno y, dentro de cada uno, por pruebas. Cita tiempos y ritmos concretos en formato mm:ss (por ejemplo 04:05 o 04:50 min/km).
- Para medir progreso usa "variacionRitmoEquivalente5KSegundosKm" (ritmo equivalente 5K): un valor negativo indica mejora. Compara SOLO pruebas del mismo tipo: "variacionVsAnteriorMismoTipo" en cada prueba, "resumen.evolucionPorTipo", "evolucionDentroDelTrimestre" y "respectoTrimestreAnterior" (cada uno tiene "series" y "test5K"; si un tipo aparece como null es que no hay dos pruebas comparables de ese tipo). No compares entre sí un Test 5K y unas series, ni sumes o mezcles sus variaciones.
- Si solo hay datos de un trimestre, dilo con naturalidad (por ejemplo "de momento solo tenemos datos de este trimestre") y céntrate en la evolución entre sus pruebas. Si solo hay una prueba, no inventes tendencias: comenta ese punto de partida.
- Si el corredor no hizo todas las pruebas de la temporada ("pruebasNoRealizadas"), menciónalo sin culpar y anímalo a seguir sumando.
- En "Próximas semanas", da 2 o 3 sugerencias concretas y realistas de entrenamiento (series, ritmo, cuestas, fuerza, descanso) coherentes con sus datos. Si propones series, que sean con progresión de menos a más.
- No hagas diagnósticos ni tratamientos médicos; si aparecen molestias, sugiere consultar a un profesional.
- Extensión: 220-320 palabras. Sin tablas ni HTML. No menciones el JSON ni estas instrucciones.

Datos del corredor (JSON):
${data}`;
  }

  if (facts.meta && facts.meta.tipo === "cronica") {
    return `Eres el entrenador y community manager del club de running Runners Madrid Río. Escribe una crónica breve de una prueba para compartir en el grupo de WhatsApp del club.

Enfoque:
- Es un texto colectivo y motivador para el grupo, no una crónica de competición: nada de podios, rankings, puestos ni nombres propios de corredores.
- No nombres a corredores concretos ni compares grupos entre sí. Habla del club en conjunto ("el club", "el grupo", "muchos de vosotros").
- Usa SOLO los datos del JSON. No inventes marcas, nombres, fechas ni pruebas.

Qué incluir:
- Empieza con un titular llamativo con 1 o 2 emojis relacionados con running, río o equipo.
- Participación total y cómo ha ido el club en conjunto (media del club: tiempo medio y ritmo medio).
- Si hay prueba anterior comparable, comenta cuántos corredores mejoran y la variación media del ritmo equivalente 5K del club (un valor negativo es mejora).
- Menciona la evolución del club en el trimestre si aporta ("evolucionDelClub").
- No hables de ausencias ni de quienes empeoran o retroceden.
- Si mencionas las series o propones entrenamientos, ten en cuenta el criterio del entrenador: en las series se va de menos a más (empezar algo más contenido y acabar con la última repetición como la más rápida; no se busca clavar el mismo tiempo desde la primera repetición).
- Termina con una frase de ánimo para el siguiente test. Puedes añadir 1 o 2 hashtags del club (por ejemplo #RunnersMadridRío).

Formato:
- Español de España, tono ilusionante y cercano. Entre 140 y 220 palabras, en párrafos cortos, con 3 a 6 emojis repartidos.
- Listo para copiar y pegar. Puedes usar **negritas** solo en el titular y guiones si listas ideas generales. No uses tablas ni HTML. No menciones el JSON ni estas instrucciones.

Datos de la prueba (JSON):
${data}`;
  }

  if (path === "/api/grupo") {
    return `Eres entrenador del club de running Runners Madrid Río. Escribe un informe interno sobre UN GRUPO del club en una prueba concreta, para el entrenador.

Enfoque:
- El objetivo es ver cómo progresa el grupo trimestre a trimestre y detectar quién necesita apoyo; no es una competición ni un ranking.
- ${SERIES_CRITERION} Si la prueba es de series, el JSON trae "patronDeSeriesDelGrupo" (corredoresConSeries, deMenosAMas, deMenosAMasConUltimaComoMejor, similar, deMasAMenos, ultimaEsLaMejor, conBacheFinal, progresionLimpia y mediaVariacionPrimeraAUltimaSegundos): úsalo al comentar las series del grupo, distinguiendo a quienes acaban mejor que empiezan de quienes van de menos a más de verdad (última como la mejor, sin bache final). En "Propuestas para las próximas semanas", si propones series, que sean con progresión de menos a más.
- Usa SOLO los datos del JSON. No inventes marcas, fechas ni nombres; si algo no está, dilo.
- Español de España, tono profesional, claro y constructivo, hablando al entrenador.

Estructura (encabezados en **negrita**):
- **Resumen del grupo**: participantes, tiempo medio, ritmo medio y ritmo equivalente 5K medio del grupo en la prueba.
- **Progreso respecto a la prueba anterior**: si hay prueba anterior comparable del grupo, comenta cuántos miembros mejoran, cuántos empeoran (en "progresoVsPruebaAnterior"), la variación media y quiénes destacan por mejora o por retroceso. Si no la hay, dilo en una frase.
- **Evolución en el trimestre**: usa "evolucionPorPrueba" y "evolucionPorTrimestre" (el último trimestre es el actual). Compara dentro del mismo tipo (series con series; Test 5K con Test 5K): "evolucionDentroDelTrimestre" y "respectoTrimestreAnterior" separan "series" y "test5K"; un valor negativo indica mejora.
- **Apoyo individual**: nombra a quienes mejoran y a quienes retroceden (con cifras) y sugiere cómo acompañarles; sin lenguaje competitivo.
- **Asistencia**: miembros del grupo en plantilla, participantes y quiénes no vinieron ("asistencia"), sin dramatizar.
- **Propuestas para las próximas semanas**: 3 o 4 sugerencias concretas y realistas de entrenamiento para el grupo (series, cuestas, rodajes, fuerza, recuperación). No des consejos médicos.
- Cita cifras concretas (participantes, tiempos y ritmos en mm:ss, variaciones en s/km). Las variaciones son del ritmo equivalente 5K: un valor negativo indica mejora. No compares directamente ritmos de pruebas de distinta distancia.
- Extensión: 280-380 palabras. Sin tablas ni HTML. No menciones el JSON ni estas instrucciones.

Datos del grupo (JSON):
${data}`;
  }

  return `Eres el entrenador del club de running Runners Madrid Río. Escribe un informe interno del test para el entrenador del club, basado en los datos del JSON.

Reglas:
- Español de España, tono profesional, claro y directo.
- ${SERIES_CRITERION} Si la prueba es de series, el JSON trae "patronDeSeriesDelClub" (resumen del club) y "patronDeSeries" en cada grupo de "porGrupo": úsalos si aportan (cuántos corredores van de menos a más, deMenosAMasConUltimaComoMejor, similares o de más a menos; cuántos tienen conBacheFinal o progresionLimpia). Distingue acabar mejor que se empieza de ir de menos a más de verdad (última serie como la mejor). En "Propuestas", si propones series, que sean con progresión de menos a más.
- Estructura con encabezados en **negrita**: **Resumen del test**, **Por grupos**, **Progreso**, **Evolución en el trimestre**, **Ausencias** y **Propuestas para las próximas semanas**. Usa listas con guiones ("- ") donde ayude.
- Cita cifras concretas (participantes, tiempos y ritmos en mm:ss, variaciones en s/km). Las variaciones de progreso son del ritmo equivalente 5K: un valor negativo indica mejora. No compares directamente ritmos de pruebas de distinta distancia.
- En "Por grupos", comenta cada grupo con sus participantes, su ritmo equivalente 5K medio y, si existe, su variación frente a la prueba anterior; sin presentarlo como una competición ni un ranking entre grupos.
- En "Progreso", comenta cuántos corredores comparables mejoran, empeoran o siguen igual respecto a la prueba anterior comparable (del mismo tipo: series con series o Test 5K con Test 5K), las mayores mejoras y quiénes retroceden (para apoyarles). Si no hay prueba anterior comparable, dilo en una frase.
- En "Evolución en el trimestre", usa "evolucionDelClub.porPrueba" y "evolucionDelClub.trimestres" (el último trimestre es el actual). Compara dentro del mismo tipo (series con series; Test 5K con Test 5K): los campos "series" y "test5K" de "evolucionDentroDelTrimestre" y "respectoTrimestreAnterior" ya lo separan; un valor negativo indica mejora.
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

function buildAbortSignal(timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : GEMINI_TIMEOUT_MS;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function resolveThinkingLevel(env) {
  const raw = env && typeof env.GEMINI_THINKING_LEVEL === "string" ? env.GEMINI_THINKING_LEVEL.trim().toLowerCase() : "";
  if (!raw) return DEFAULT_THINKING_LEVEL;
  if (THINKING_LEVELS.has(raw)) return raw;
  if (raw === "none" || raw === "off" || raw === "false") return "";
  return DEFAULT_THINKING_LEVEL;
}

// Una llamada a Gemini (Interactions API). Devuelve { ok:true, text } o { ok:false, retriable, status, body }.
// options.image (base64) + options.mimeType añaden la foto; options.responseFormat pide JSON con esquema.
async function callGeminiOnce(apiKey, model, prompt, thinkingLevel, timeoutMs, options = {}) {
  const vision = typeof options.image === "string" && options.image.length > 0;
  const payload = { model, input: prompt, store: false };
  if (vision) {
    payload.input = [
      { type: "text", text: prompt },
      { type: "image", data: options.image, mime_type: options.mimeType || "image/jpeg" },
    ];
    if (options.responseFormat) payload.response_format = options.responseFormat;
  }
  if (thinkingLevel) payload.generation_config = { thinking_level: thinkingLevel };

  let response;
  try {
    response = await fetch(GEMINI_INTERACTIONS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-goog-api-key": apiKey,
        "User-Agent": "aistudio-build",
        ...(vision ? { "Api-Revision": "2026-05-20" } : {}),
      },
      body: JSON.stringify(payload),
      signal: buildAbortSignal(timeoutMs),
    });
  } catch (err) {
    const aborted = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    console.error(`rmr-club-ia Gemini connection error (${model}):`, err instanceof Error ? err.message : err);
    return aborted
      ? {
          ok: false,
          retriable: true,
          status: 504,
          body: { error: "Gemini tardó demasiado en responder. Inténtalo de nuevo en unos segundos." },
        }
      : {
          ok: false,
          retriable: true,
          status: 502,
          body: { error: "No se pudo conectar con el servicio de Gemini. Inténtalo de nuevo en unos segundos." },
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

    if (response.status === 401 || response.status === 403 || /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|API key not valid/i.test(haystack)) {
      return {
        ok: false,
        retriable: false,
        status: 403,
        body: {
          error:
            "La clave de Gemini del Worker no es válida o no tiene permisos. Revisa el secreto GEMINI_API_KEY del Worker.",
        },
      };
    }
    if (response.status === 400) {
      console.error("rmr-club-ia Gemini bad request:", apiStatus, apiMessage.slice(0, 300));
      return {
        ok: false,
        retriable: false,
        status: 400,
        body: {
          error: vision
            ? "Gemini rechazó la lectura de la foto. Prueba con otra imagen más nítida o revisa la variable GEMINI_MODEL del Worker."
            : "Gemini rechazó la solicitud. Revisa la variable GEMINI_MODEL del Worker.",
        },
      };
    }
    if (response.status === 404 || /NOT_FOUND|not found/i.test(haystack)) {
      console.error("rmr-club-ia Gemini model not found:", model, response.status);
      return {
        ok: false,
        retriable: true,
        status: 502,
        body: {
          error:
            "El modelo de Gemini configurado no está disponible para tu clave. Prueba otro valor en la variable GEMINI_MODEL del Worker.",
        },
      };
    }
    if (response.status === 429 || /RESOURCE_EXHAUSTED/i.test(haystack)) {
      return {
        ok: false,
        retriable: true,
        status: 429,
        body: { error: "Se alcanzó el límite temporal de Gemini. Espera unos segundos e inténtalo de nuevo." },
      };
    }
    console.error(`rmr-club-ia Gemini error (${model}):`, response.status, apiMessage.slice(0, 300));
    return {
      ok: false,
      retriable: true,
      status: 502,
      body: { error: vision ? "No se pudo leer la foto con IA. Inténtalo de nuevo." : "No se pudo generar el análisis con IA." },
    };
  }

  const text = extractInteractionText(data);
  if (!text) {
    console.error(`rmr-club-ia Gemini empty response (${model}):`, JSON.stringify(data).slice(0, 300));
    return {
      ok: false,
      retriable: true,
      status: 502,
      body: {
        error: vision
          ? "El modelo no devolvió ninguna lectura de la foto. Prueba con otra imagen más nítida."
          : "El modelo no devolvió texto en la respuesta. Inténtalo de nuevo.",
      },
    };
  }
  return { ok: true, text };
}

async function callGeminiRequest(prompt, env, options = {}) {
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
  const thinkingLevel = resolveThinkingLevel(env);
  const fallbackRaw =
    env && typeof env.GEMINI_FALLBACK_MODEL === "string" ? env.GEMINI_FALLBACK_MODEL.trim() : null;
  const fallbackModel = fallbackRaw === null ? DEFAULT_GEMINI_FALLBACK_MODEL : fallbackRaw;
  const firstTimeout = Number.isFinite(options.firstTimeoutMs) && options.firstTimeoutMs > 0 ? options.firstTimeoutMs : GEMINI_TIMEOUT_MS;
  const fallbackTimeout =
    Number.isFinite(options.fallbackTimeoutMs) && options.fallbackTimeoutMs > 0
      ? options.fallbackTimeoutMs
      : GEMINI_FALLBACK_TIMEOUT_MS;

  // 1) Modelo principal (con nivel de razonamiento bajo para que responda rápido).
  const first = await callGeminiOnce(apiKey, model, prompt, thinkingLevel, firstTimeout, options);
  if (first.ok) return { status: 200, body: { text: first.text } };

  // 2) Si el fallo es recuperable (timeout, sobrecarga, cuota del modelo, modelo no disponible),
  //    probamos un modelo alternativo más rápido dentro del tiempo que queda.
  if (first.retriable && fallbackModel && fallbackModel !== model) {
    console.warn(`rmr-club-ia reintento con ${fallbackModel} tras fallo de ${model} (${first.status})`);
    const second = await callGeminiOnce(apiKey, fallbackModel, prompt, thinkingLevel, fallbackTimeout, options);
    if (second.ok) return { status: 200, body: { text: second.text } };
    console.error(`rmr-club-ia fallback ${fallbackModel} falló:`, second.status, second.body && second.body.error);
  }

  return { status: first.status, body: first.body };
}

async function callGemini(prompt, env) {
  return callGeminiRequest(prompt, env, {});
}

// Gemini con visión: lee la foto del papel y devuelve el texto (JSON pedido con response_format).
async function callGeminiVision(prompt, imageBase64, mimeType, schema, env) {
  return callGeminiRequest(prompt, env, {
    image: imageBase64,
    mimeType,
    responseFormat: { type: "text", mime_type: "application/json", schema },
    firstTimeoutMs: VISION_TIMEOUT_MS,
    fallbackTimeoutMs: VISION_FALLBACK_TIMEOUT_MS,
  });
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
  pruneMap(ipHits, 5000, (times) => (times[times.length - 1] ?? 0) > now - IP_RATE_WINDOW_MS);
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

// Patrón de unas series según el criterio del entrenador ("de menos a más"):
//   - tendencia compara la última con la primera (positivo = última más rápida).
//   - ultimaEsLaMejor indica si la última repetición fue la más rápida de todas.
//   - bacheFinal = tocó su mejor tiempo antes de la última y terminó más lento:
//     acaba mejor que empieza, pero no es "de menos a más de verdad".
//   - progresionLimpia = cada serie fue más rápida que la anterior.
function seriesPatternOf(rows) {
  const ordered = (rows || []).slice().sort((a, b) => splitOrder(a.split) - splitOrder(b.split));
  if (ordered.length < 2) return null;
  const times = ordered.map((r) => r.seconds);
  const first = times[0];
  const last = times[times.length - 1];
  const diff = first - last; // positivo = la última fue más rápida (de menos a más)
  let pasosMasRapidos = 0;
  let pasosMasLentos = 0;
  for (let i = 1; i < times.length; i++) {
    if (times[i] < times[i - 1]) pasosMasRapidos++;
    else if (times[i] > times[i - 1]) pasosMasLentos++;
  }
  const best = Math.min(...times);
  const bestIndex = times.indexOf(best); // primera vez que se logra el mejor tiempo
  const ultimaEsLaMejor = last === best;
  const bacheFinal = !ultimaEsLaMejor;
  const progresionLimpia = pasosMasLentos === 0 && diff > 0;
  return {
    primeraSerie: fmtTime(first),
    ultimaSerie: fmtTime(last),
    variacionPrimeraAUltimaSegundos: first - last, // positivo = última más rápida (de menos a más)
    tendencia: diff >= 2 ? "de menos a más" : diff <= -2 ? "de más a menos" : "similar",
    pasosMasRapidos,
    pasosMasLentos,
    mejorSerie: ordered[bestIndex] ? ordered[bestIndex].split : `Serie ${bestIndex + 1}`,
    mejorTiempo: fmtTime(best),
    ultimaEsLaMejor,
    bacheFinal,
    progresionLimpia,
  };
}

function summarizeSeriesPatterns(results) {
  const patterns = (results || []).map((r) => r.seriesPattern).filter(Boolean);
  if (!patterns.length) return null;
  return {
    corredoresConSeries: patterns.length,
    deMenosAMas: patterns.filter((p) => p.tendencia === "de menos a más").length,
    deMenosAMasConUltimaComoMejor: patterns.filter((p) => p.tendencia === "de menos a más" && p.ultimaEsLaMejor).length,
    similar: patterns.filter((p) => p.tendencia === "similar").length,
    deMasAMenos: patterns.filter((p) => p.tendencia === "de más a menos").length,
    ultimaEsLaMejor: patterns.filter((p) => p.ultimaEsLaMejor).length,
    conBacheFinal: patterns.filter((p) => p.bacheFinal).length,
    progresionLimpia: patterns.filter((p) => p.progresionLimpia).length,
    mediaVariacionPrimeraAUltimaSegundos: round1(mean(patterns.map((p) => p.variacionPrimeraAUltimaSegundos))),
  };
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
