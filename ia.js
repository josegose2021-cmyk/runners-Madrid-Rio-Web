/* Panel del entrenador · Runners Madrid Río
   Página estática que habla con el Cloudflare Worker «rmr-club-ia» (Google Sheets + Gemini).
   La clave de Gemini y la clave de entrenador (TRAINER_KEY) viven solo en el Worker.
   Aquí la clave de entrenador se guarda únicamente en sessionStorage (se borra al cerrar la pestaña). */
(function () {
  "use strict";

  var DEFAULT_IA_URL = "https://rmr-club-ia.josegose2021.workers.dev";
  var SESSION_KEY = "rmr_trainer_key_v2";
  var OPTIONS_TIMEOUT_MS = 20000;
  var AI_TIMEOUT_MS = 75000;
  var VERIFY_TIMEOUT_MS = 15000;
  var NUEVA_TIMEOUT_MS = 25000;
  var READ_TIMEOUT_MS = 85000;
  var SAVE_TIMEOUT_MS = 30000;
  var TAB_ORDER = ["test", "grupo", "nueva"];
  // Meses en orden escolar (de octubre a septiembre), igual que la hoja.
  var SCHOOL_MONTHS = [
    "Octubre", "Noviembre", "Diciembre",
    "Enero", "Febrero", "Marzo",
    "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre",
  ];
  var DEFAULT_COLUMNS = ["Temporada", "Trimestre", "Mes", "Grupo", "Nombre", "Prueba", "Parcial / Serie", "Tiempo"];

  var PANELS = {
    test: {
      loading: "test-loading",
      loadingText: "test-loading-text",
      error: "test-error",
      errorText: "test-error-text",
      result: "test-result",
      title: "test-result-title",
      text: "test-result-text",
      meta: "test-result-meta",
      copy: "test-copy",
    },
    grupo: {
      loading: "grupo-loading",
      loadingText: "grupo-loading-text",
      error: "grupo-error",
      errorText: "grupo-error-text",
      result: "grupo-result",
      title: "grupo-result-title",
      text: "grupo-result-text",
      meta: "grupo-result-meta",
      copy: "grupo-copy",
    },
  };

  var state = {
    options: null,
    key: "",
    gateBusy: false,
    busy: { test: null, grupo: false },
    results: { test: null, grupo: null },
    np: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function apiUrl(path) {
    var base = (typeof window.RMR_IA_URL === "string" && window.RMR_IA_URL) || DEFAULT_IA_URL;
    return String(base).replace(/\/+$/, "") + path;
  }

  function sessionGet(key) {
    try {
      return window.sessionStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function sessionSet(key, value) {
    try {
      window.sessionStorage.setItem(key, value);
    } catch (e) {
      /* almacenamiento no disponible: la clave se pedirá en cada recarga */
    }
  }

  function sessionRemove(key) {
    try {
      window.sessionStorage.removeItem(key);
    } catch (e) {
      /* nada que borrar */
    }
  }

  /* ------------------------------------------------------------------ análisis guardados en este navegador */

  var AI_STORE_PREFIX = "rmr.panelIA.v1:";
  var AI_STORE_VERSION = 1;
  var AI_STORE_MAX = 40;

  function aiStoreKey(key) {
    return AI_STORE_PREFIX + key;
  }

  function readLocalResult(key) {
    try {
      var raw = window.localStorage.getItem(aiStoreKey(key));
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (!obj || obj.v !== AI_STORE_VERSION || typeof obj.text !== "string" || !obj.text.trim()) return null;
      return {
        text: obj.text,
        meta: obj.meta && typeof obj.meta === "object" ? obj.meta : {},
        fingerprint: typeof obj.fingerprint === "string" ? obj.fingerprint : "",
        savedAt: Number(obj.savedAt) || 0,
      };
    } catch (e) {
      return null;
    }
  }

  function pruneLocalResults(ls) {
    var entries = [];
    for (var i = 0; i < ls.length; i++) {
      var name = ls.key(i);
      if (!name || name.indexOf(AI_STORE_PREFIX) !== 0) continue;
      var at = 0;
      try {
        at = Number(JSON.parse(ls.getItem(name) || "{}").savedAt) || 0;
      } catch (e) {
        at = 0;
      }
      entries.push({ name: name, at: at });
    }
    if (entries.length <= AI_STORE_MAX) return;
    entries.sort(function (a, b) {
      return a.at - b.at;
    });
    for (var j = 0; j < entries.length - AI_STORE_MAX; j++) {
      try {
        ls.removeItem(entries[j].name);
      } catch (e) {
        /* nada que borrar */
      }
    }
  }

  function writeLocalResult(key, entry) {
    try {
      var ls = window.localStorage;
      if (!ls) return;
      ls.setItem(
        aiStoreKey(key),
        JSON.stringify({
          v: AI_STORE_VERSION,
          text: entry.text,
          meta: entry.meta || {},
          fingerprint: entry.fingerprint || "",
          savedAt: entry.savedAt || Date.now(),
        })
      );
      pruneLocalResults(ls);
    } catch (e) {
      /* cuota llena o almacenamiento bloqueado: el resultado sigue en pantalla */
    }
  }

  /* ------------------------------------------------------------------ puerta */

  function showGateError(message) {
    var error = $("gate-error");
    error.textContent = message || "";
    error.hidden = !message;
  }

  function setGateBusy(busy) {
    state.gateBusy = busy;
    var btn = $("gate-submit");
    btn.disabled = busy;
    btn.textContent = busy ? "Comprobando…" : "Entrar";
  }

  function showGate(message) {
    $("ia-main").hidden = true;
    $("ia-gate").hidden = false;
    showGateError(message || "");
    setTimeout(function () {
      try {
        $("gate-key").focus();
      } catch (e) {}
    }, 30);
  }

  function showMain() {
    $("ia-gate").hidden = true;
    $("ia-main").hidden = false;
    if (!state.options) loadOptions();
    if ($("tab-nueva").getAttribute("aria-selected") === "true") ensureNuevaLoaded();
  }

  function resetPanels() {
    clearPanelFeedback("test");
    clearPanelFeedback("grupo");
    setSelectMessage("test-select", "Cargando pruebas…");
    setSelectMessage("grupo-test-select", "Cargando pruebas…");
    setSelectMessage("grupo-select", "Cargando grupos…");
    resetNuevaPanel();
  }

  function lockOut(message) {
    sessionRemove(SESSION_KEY);
    state.key = "";
    state.options = null;
    resetPanels();
    showGate(
      (message || "La clave de entrenador no es válida.") +
        " Vuelve a escribir la clave de entrenador para entrar."
    );
  }

  async function checkKey(key) {
    var res;
    try {
      res = await fetchWithTimeout(
        apiUrl("/api/entrenador/verificar"),
        {
          method: "GET",
          headers: { "X-Trainer-Key": key, Accept: "application/json" },
        },
        VERIFY_TIMEOUT_MS
      );
    } catch (err) {
      return { ok: false, status: 0, message: err && err.message ? err.message : "No se pudo conectar." };
    }
    var data = await readJson(res);
    if (res.ok && data && data.ok !== false) return { ok: true, status: res.status };
    var message =
      data && typeof data.error === "string" && data.error
        ? data.error
        : "No se pudo comprobar la clave de entrenador (HTTP " + res.status + ").";
    return { ok: false, status: res.status, message: message };
  }

  async function onGateSubmit(event) {
    event.preventDefault();
    if (state.gateBusy) return;
    var input = $("gate-key");
    var key = String(input.value || "").trim();
    if (!key) {
      showGateError("Escribe la clave de entrenador.");
      try {
        input.focus();
      } catch (e) {}
      return;
    }
    showGateError("");
    setGateBusy(true);
    var result = await checkKey(key);
    setGateBusy(false);
    if (result.ok) {
      state.key = key;
      sessionSet(SESSION_KEY, key);
      input.value = "";
      $("gate-error").hidden = true;
      showMain();
      return;
    }
    showGateError(result.message);
    if (result.status === 401) {
      try {
        input.select();
      } catch (e) {}
    }
  }

  async function tryStoredKey() {
    var stored = sessionGet(SESSION_KEY);
    if (!stored) {
      showGate();
      return;
    }
    showGate("");
    setGateBusy(true);
    var result = await checkKey(stored);
    setGateBusy(false);
    if (result.ok) {
      state.key = stored;
      showMain();
      return;
    }
    if (result.status === 401 || result.status === 500) {
      sessionRemove(SESSION_KEY);
      showGate(result.message);
    } else {
      showGate(result.message + " Vuelve a intentarlo en unos segundos.");
    }
  }

  function logout() {
    sessionRemove(SESSION_KEY);
    state.key = "";
    state.options = null;
    resetPanels();
    showGate();
  }

  /* ------------------------------------------------------------------ red */

  function friendlyNetworkError() {
    return new Error(
      "No se pudo conectar con el servidor de análisis. Comprueba tu conexión e inténtalo de nuevo."
    );
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    var controller = new AbortController();
    var timer = setTimeout(function () {
      controller.abort();
    }, timeoutMs);
    try {
      return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("La petición está tardando demasiado. Inténtalo de nuevo en unos segundos.");
      }
      throw friendlyNetworkError();
    } finally {
      clearTimeout(timer);
    }
  }

  async function readJson(res) {
    try {
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  async function postTrainer(path, body) {
    var res;
    try {
      res = await fetchWithTimeout(
        apiUrl(path),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Trainer-Key": state.key,
          },
          body: JSON.stringify(body),
        },
        AI_TIMEOUT_MS
      );
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("El análisis está tardando demasiado. Inténtalo de nuevo en unos segundos.");
      }
      if (err && /petición está tardando/.test(err.message || "")) {
        throw new Error("El análisis está tardando demasiado. Inténtalo de nuevo en unos segundos.");
      }
      throw friendlyNetworkError();
    }
    var data = await readJson(res);
    if (res.status === 401) {
      var authErr = new Error(
        (data && typeof data.error === "string" && data.error) || "Clave de entrenador incorrecta."
      );
      authErr.auth = true;
      throw authErr;
    }
    if (!res.ok || !data || data.ok === false) {
      var message =
        data && typeof data.error === "string" && data.error
          ? data.error
          : "No se pudo completar el análisis (HTTP " + res.status + ").";
      throw new Error(message);
    }
    // Respuesta de «sin cambios»: el análisis guardado en este navegador sigue al día.
    if (data.unchanged === true) return data;
    if (typeof data.text !== "string" || !data.text.trim()) {
      throw new Error("El servidor no devolvió texto. Inténtalo de nuevo.");
    }
    return data;
  }


  // POST de la pestaña «Nueva prueba» (leer-papel, validar-prueba, guardar-prueba).
  // No lanza error por HTTP no-2xx: devuelve {status, ok, data} y solo trata aparte
  // el 401 (cierra sesión) y los timeouts/red.
  async function postTrainerAction(path, body, timeoutMs, slowMessage) {
    var res;
    try {
      res = await fetchWithTimeout(
        apiUrl(path),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Trainer-Key": state.key,
          },
          body: JSON.stringify(body),
        },
        timeoutMs
      );
    } catch (err) {
      if (err && /petición está tardando/.test(err.message || "")) {
        throw new Error(slowMessage || "La petición está tardando demasiado. Inténtalo de nuevo en unos segundos.");
      }
      throw err;
    }
    var data = await readJson(res);
    if (res.status === 401) {
      var authErr = new Error(
        (data && typeof data.error === "string" && data.error) || "Clave de entrenador incorrecta."
      );
      authErr.auth = true;
      throw authErr;
    }
    return { status: res.status, ok: res.ok, data: data };
  }

  /* ------------------------------------------------------------------ opciones */

  function setSelectMessage(id, text) {
    var select = $(id);
    select.innerHTML = "";
    var option = document.createElement("option");
    option.value = "";
    option.textContent = text;
    select.appendChild(option);
    select.disabled = true;
  }

  function syncButtons() {
    var hasOptions = !!state.options;
    var testSelect = $("test-select");
    var grupoTestSelect = $("grupo-test-select");
    var grupoSelect = $("grupo-select");
    var testBusy = !!state.busy.test;
    var grupoBusy = !!state.busy.grupo;

    testSelect.disabled = !hasOptions || testBusy;
    $("btn-cronica").disabled = !hasOptions || testBusy || !testSelect.value;
    $("btn-informe").disabled = !hasOptions || testBusy || !testSelect.value;

    grupoTestSelect.disabled = !hasOptions || grupoBusy;
    grupoSelect.disabled = !hasOptions || grupoBusy;
    $("btn-grupo").disabled = !hasOptions || grupoBusy || !grupoTestSelect.value || !grupoSelect.value;
    syncNuevaControls();
  }

  function fillTestSelect(id, tests) {
    var select = $(id);
    select.innerHTML = "";
    if (!tests.length) {
      setSelectMessage(id, "No hay pruebas disponibles");
      return;
    }
    tests.forEach(function (t) {
      var option = document.createElement("option");
      option.value = t.month + "||" + t.event;
      option.textContent = t.label + " (" + t.participantes + ")";
      option.title =
        t.label + " · " + t.participantes + (t.participantes === 1 ? " corredor" : " corredores");
      select.appendChild(option);
    });
    // Por defecto, la última prueba de la temporada (la más reciente)
    select.value = tests[tests.length - 1].month + "||" + tests[tests.length - 1].event;
    select.disabled = false;
  }

  function fillGroupSelect(groups) {
    var select = $("grupo-select");
    select.innerHTML = "";
    var placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Elige un grupo…";
    select.appendChild(placeholder);
    groups.forEach(function (g) {
      var option = document.createElement("option");
      option.value = g;
      option.textContent = g;
      select.appendChild(option);
    });
    select.value = "";
    select.disabled = false;
  }

  async function loadOptions() {
    var errorBox = $("options-error");
    var errorText = $("options-error-text");
    errorBox.hidden = true;
    setSelectMessage("test-select", "Cargando pruebas…");
    setSelectMessage("grupo-test-select", "Cargando pruebas…");
    setSelectMessage("grupo-select", "Cargando grupos…");
    syncButtons();

    try {
      var res = await fetchWithTimeout(
        apiUrl("/api/opciones"),
        { headers: { Accept: "application/json" } },
        OPTIONS_TIMEOUT_MS
      );
      var data = await readJson(res);
      if (!res.ok || !data || data.ok === false) {
        throw new Error(
          data && typeof data.error === "string" && data.error
            ? data.error
            : "No se pudieron cargar las pruebas y los grupos (HTTP " + res.status + ")."
        );
      }
      if (!Array.isArray(data.tests) || !Array.isArray(data.groups)) {
        throw new Error("Respuesta no válida del servidor de análisis.");
      }
      state.options = data;
      if (data.season) $("season-label").textContent = data.season;
      fillTestSelect("test-select", data.tests);
      fillTestSelect("grupo-test-select", data.tests);
      fillGroupSelect(data.groups);
      syncButtons();
    } catch (err) {
      var base = err && err.message ? err.message : "No se pudieron cargar los datos.";
      errorText.textContent =
        base + " Si acabas de publicar el Worker, espera un minuto y pulsa «Reintentar».";
      errorBox.hidden = false;
      setSelectMessage("test-select", "No disponible");
      setSelectMessage("grupo-test-select", "No disponible");
      setSelectMessage("grupo-select", "No disponible");
      syncButtons();
    }
  }

  /* ------------------------------------------------------------------ nueva prueba */

  // Trimestre natural de un mes según el orden escolar de la hoja:
  // Trimestre 1 = Oct-Dic, Trimestre 2 = Ene-Mar, Trimestre 3 = Abr-Sep.
  function naturalQuarter(month) {
    var idx = SCHOOL_MONTHS.indexOf(month);
    if (idx < 0) return "1";
    if (idx <= 2) return "1";
    if (idx <= 5) return "2";
    return "3";
  }

  function currentMonthName() {
    var names = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    try {
      return names[new Date().getMonth()] || "";
    } catch (e) {
      return "";
    }
  }

  function nuevaEmptyState() {
    return {
      data: null,
      loading: false,
      reading: false,
      stage: "",
      saving: false,
      photo: null,
      photoSeq: 0,
      rowSeq: 0,
      rows: [],
      cols: 2,
      readAvisos: [],
      readTitulo: "",
      readPrueba: "",
      validation: null,
      resultSig: "",
      localErrors: [],
      pending: false,
      validating: false,
      reqId: 0,
      timer: null,
      verifyError: "",
      saveError: "",
      readError: "",
      success: null,
      successRequest: null,
      lastGroup: "",
      lastEvent: "",
    };
  }

  function resetNuevaPanel() {
    state.np = nuevaEmptyState();
    setSelectMessage("np-month", "Cargando…");
    setSelectMessage("np-season", "Cargando…");
    setSelectMessage("np-quarter", "Cargando…");
    setSelectMessage("np-group", "Cargando grupos…");
    setSelectMessage("np-event", "Cargando pruebas…");
    $("np-error").hidden = true;
    $("np-retry").hidden = true;
    $("np-loading").hidden = true;
    $("np-workspace").hidden = true;
    $("np-success").hidden = true;
    $("np-photo-card").hidden = false;
    $("np-grid-card").hidden = true;
    $("np-read-error").hidden = true;
    $("np-read-error-text").textContent = "";
    $("np-read-notes").hidden = true;
    $("np-read-notes").innerHTML = "";
    $("np-error-text").textContent = "";
    $("np-destino").hidden = true;
    $("np-destino").textContent = "";
    $("np-thead").innerHTML = "";
    $("np-tbody").innerHTML = "";
    $("np-preview").removeAttribute("src");
    $("np-preview-meta").textContent = "";
    $("np-preview-wrap").hidden = true;
    $("np-drop-empty").hidden = false;
    $("np-reading").hidden = true;
    $("np-tsv").textContent = "";
    $("np-tsv").hidden = true;
    $("np-header-wrap").hidden = true;
    $("np-header").checked = false;
    $("np-sin").hidden = true;
    $("np-errors").hidden = true;
    $("np-warnings").hidden = true;
    $("np-verify-error").hidden = true;
    $("np-save-error").hidden = true;
    $("np-status-title").textContent = "";
    $("np-status-sub").hidden = true;
    $("np-success-text").textContent = "";
    $("np-file").value = "";
  }

  function ensureNuevaLoaded() {
    if (state.np.data || state.np.loading) return;
    loadNuevaPrueba();
  }

  function fillSelectOptions(id, items, selected) {
    var select = $(id);
    select.innerHTML = "";
    items.forEach(function (it) {
      var option = document.createElement("option");
      option.value = it.value;
      option.textContent = it.text;
      if (it.disabled) option.disabled = true;
      select.appendChild(option);
    });
    select.value = selected;
    if (select.selectedIndex === -1 && items.length) select.selectedIndex = 0;
    select.disabled = items.length === 0;
  }

  function fillNuevaSelects(data) {
    var seasons = (data.seasons && data.seasons.length ? data.seasons.slice() : []).filter(Boolean);
    if (data.season && seasons.indexOf(data.season) === -1) seasons.push(data.season);
    if (!seasons.length && data.season) seasons.push(data.season);
    fillSelectOptions(
      "np-season",
      seasons.map(function (s) {
        return { value: s, text: s };
      }),
      data.season || seasons[seasons.length - 1] || ""
    );

    var quarters = (data.quarters && data.quarters.length ? data.quarters : ["1", "2", "3"]).map(String);
    fillSelectOptions(
      "np-quarter",
      quarters.map(function (q) {
        return { value: q, text: q };
      }),
      "1"
    );

    var months = (data.months || []).slice();
    var month = currentMonthName();
    if (months.indexOf(month) === -1) month = months[0] || "";
    fillSelectOptions(
      "np-month",
      months.map(function (m) {
        return { value: m, text: m };
      }),
      month
    );
    var quarter = naturalQuarter(month);
    if (quarters.indexOf(quarter) !== -1) $("np-quarter").value = quarter;

    var groups = (data.groups || []).slice().sort(function (a, b) {
      return (Number(a.orden) || 0) - (Number(b.orden) || 0);
    });
    var groupItems = [{ value: "", text: "Elige un grupo…" }].concat(
      groups.map(function (g) {
        return { value: g.nombre, text: g.nombre + (g.activo === false ? " (oculto)" : "") };
      })
    );
    fillSelectOptions("np-group", groupItems, "");

    var events = data.events || [];
    var eventItems = [];
    events.forEach(function (e) {
      var suffix = e.soportada === false ? " (no soportada)" : e.activa === false ? " (inactiva)" : "";
      eventItems.push({ value: e.nombre, text: e.nombre + suffix, disabled: e.soportada === false || e.activa === false });
    });
    var firstEnabled = "";
    eventItems.forEach(function (it) {
      if (!it.disabled && !firstEnabled) firstEnabled = it.value;
    });
    if (!eventItems.length || !firstEnabled) {
      fillSelectOptions("np-event", [{ value: "", text: "No hay pruebas disponibles" }], "");
      $("np-event").disabled = true;
    } else {
      fillSelectOptions("np-event", eventItems, firstEnabled);
    }
    state.np.lastGroup = $("np-group").value;
    state.np.lastEvent = $("np-event").value;
  }

  function currentNuevaEvent() {
    var data = state.np.data;
    if (!data) return null;
    var name = $("np-event").value;
    var events = data.events || [];
    for (var i = 0; i < events.length; i++) {
      if (events[i].nombre === name) return events[i];
    }
    return null;
  }

  function currentNuevaIs5k() {
    var event = currentNuevaEvent();
    if (event) return event.tipo === "5k" || event.nombre === "Test 5K";
    return $("np-event").value === "Test 5K";
  }

  function nuevaSplitFor(col, is5k) {
    if (is5k) return col === 0 ? "2.5K" : "5K";
    return "Serie " + (col + 1);
  }

  function colForSplit(split, is5k) {
    var t = String(split || "").trim();
    if (is5k) {
      if (/^2[.,]5\s*k$/i.test(t)) return 0;
      if (/^5\s*k$/i.test(t)) return 1;
      return -1;
    }
    var m = t.match(/^serie\s*(\d+)$/i);
    return m ? Number(m[1]) - 1 : -1;
  }

  function personKeyLite(name) {
    var t = String(name == null ? "" : name).trim();
    try {
      t = t.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    } catch (e) {}
    return t.toLowerCase().replace(/\s+/g, " ");
  }

  function groupRunnersFor(group) {
    var data = state.np.data;
    if (!data) return [];
    var key = String(group || "").trim().toLowerCase();
    return (data.roster || []).filter(function (r) {
      return (r.grupos || []).some(function (g) {
        return String(g).trim().toLowerCase() === key;
      });
    });
  }

  // Clave de opción para un invitado de otro grupo: pareja nombre + grupo oficial
  // (cada Nombre+Grupo es una ficha distinta; puede haber varias personas con el mismo nombre).
  var GUEST_PREFIX = "__g__";
  var GUEST_SEP = "||";
  function guestKey(nombre, grupo) {
    return GUEST_PREFIX + String(grupo || "") + GUEST_SEP + String(nombre || "");
  }
  function parseGuestKey(value) {
    var v = String(value || "");
    if (v.indexOf(GUEST_PREFIX) !== 0) return null;
    var rest = v.slice(GUEST_PREFIX.length);
    var pos = rest.indexOf(GUEST_SEP);
    if (pos < 0) return null;
    return { grupo: rest.slice(0, pos), nombre: rest.slice(pos + GUEST_SEP.length) };
  }
  function rowDestGroup(row) {
    if (row && row.nuevo !== true && row.grupo) return String(row.grupo).trim();
    return String(($("np-group") && $("np-group").value) || "").trim();
  }
  // Corredores de Corredores que NO son del grupo elegido: una entrada por cada
  // pareja nombre+grupo. Se pueden añadir como invitados y se guardan en SU grupo.
  function rosterOthersFor(group) {
    var data = state.np.data;
    if (!data) return [];
    var key = String(group || "").trim().toLowerCase();
    var out = [];
    (data.roster || []).forEach(function (r, idx) {
      var titles = Array.isArray(r.gruposTitulo) && r.gruposTitulo.length ? r.gruposTitulo : r.grupos || [];
      (r.grupos || []).forEach(function (g, gi) {
        if (String(g).trim().toLowerCase() === key) return;
        out.push({
          nombre: r.nombre,
          grupo: g,
          grupoTitulo: titles[gi] || g,
          oculto: r.oculto === true,
          order: idx,
          groupOrder: gi,
        });
      });
    });
    return out;
  }
  function guestMetaText(row) {
    if (!row || row.nuevo === true || !row.grupo) return "";
    var hidden = false;
    var others = rosterOthersFor($("np-group") ? $("np-group").value : "");
    for (var i = 0; i < others.length; i++) {
      if (others[i].nombre === row.nombre && others[i].grupo === row.grupo) {
        hidden = others[i].oculto === true;
        break;
      }
    }
    return "Invitado · se guardará en " + row.grupo + " (su grupo" + (hidden ? "; seguirá oculto en la web" : "") + ")";
  }

  function runnerGroupsLabel(r) {
    var titles = Array.isArray(r.gruposTitulo) && r.gruposTitulo.length ? r.gruposTitulo : r.grupos || [];
    return titles.join(", ");
  }

  // Devuelve el corredor de Corredores (del grupo o de otro) con ese nombre exacto.
  function rosterRunnerByName(name) {
    var data = state.np.data;
    if (!data || !name) return null;
    var list = data.roster || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].nombre === name) return list[i];
    }
    return null;
  }

  function newNuevaRow(partial) {
    var p = partial || {};
    var series = [];
    if (Array.isArray(p.series)) {
      for (var i = 0; i < p.series.length; i++) series.push(String(p.series[i] == null ? "" : p.series[i]));
    }
    return {
      id: "r" + ++state.np.rowSeq,
      nombre: p.nombre || "",
      grupo: p.grupo || "",
      nombrePapel: p.nombrePapel || "",
      nuevo: p.nuevo === true,
      series: series,
      duda: p.duda === true,
      nota: p.nota || "",
      sugerencias: Array.isArray(p.sugerencias) ? p.sugerencias.slice() : [],
      fuera: Array.isArray(p.fuera) ? p.fuera.slice() : [],
    };
  }

  function findNuevaRow(id) {
    var rows = state.np.rows;
    for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i];
    return null;
  }

  function nuevaRequestBase() {
    return {
      season: $("np-season").value,
      quarter: $("np-quarter").value,
      month: $("np-month").value,
      group: $("np-group").value,
      event: $("np-event").value,
    };
  }

  // Filas que se mandan al Worker (solo celdas con texto) y errores locales detectados
  // antes de enviar (fila sin corredor o corredor sin ningún tiempo).
  function collectNuevaRows() {
    var np = state.np;
    var rows = [];
    var localErrors = [];
    var is5k = currentNuevaIs5k();
    np.rows.forEach(function (row, idx) {
      var any = false;
      for (var i = 0; i < row.series.length; i++) {
        if (String(row.series[i] || "").trim()) {
          any = true;
          break;
        }
      }
      var isNew = row.nuevo === true;
      var runnerName = isNew ? String(row.nombre || "").replace(/\s+/g, " ").trim() : row.nombre;
      if (isNew) {
        if (!runnerName) {
          localErrors.push({
            mensaje:
              "Fila " +
              (idx + 1) +
              (row.nombrePapel ? " («" + row.nombrePapel + "»)" : "") +
              ": escribe el nombre del corredor nuevo.",
            rowId: row.id,
            runner: "",
            split: "",
          });
          return;
        }
        if (runnerName.length < 2) {
          localErrors.push({
            mensaje: "Fila " + (idx + 1) + ": el nombre del corredor nuevo es demasiado corto.",
            rowId: row.id,
            runner: "",
            split: "",
          });
          return;
        }
      } else if (!row.nombre) {
        if (any) {
          localErrors.push({
            mensaje:
              "Fila " +
              (idx + 1) +
              (row.nombrePapel ? " («" + row.nombrePapel + "»)" : "") +
              ": elige a qué corredor corresponde en la lista.",
            rowId: row.id,
            runner: "",
            split: "",
          });
        }
        return;
      }
      if (!any) {
        localErrors.push({
          mensaje: (runnerName || "Corredor nuevo") + ": no tiene ningún tiempo.",
          rowId: row.id,
          runner: runnerName || "",
          split: "",
        });
        return;
      }
      var grupoDest = !isNew && row.grupo ? String(row.grupo).trim() : "";
      for (var c = 0; c < np.cols; c++) {
        var value = String(row.series[c] == null ? "" : row.series[c]).trim();
        if (value) {
          var item = { runner: runnerName, split: nuevaSplitFor(c, is5k), time: value, nuevo: isNew };
          if (grupoDest) item.grupo = grupoDest;
          rows.push(item);
        }
      }
    });
    return { rows: rows, localErrors: localErrors };
  }

  function currentNuevaRequest() {
    var base = nuevaRequestBase();
    return {
      season: base.season,
      quarter: base.quarter,
      month: base.month,
      group: base.group,
      event: base.event,
      rows: collectNuevaRows().rows,
    };
  }

  function currentNuevaSig() {
    return JSON.stringify(currentNuevaRequest());
  }

  function isNuevaPending() {
    return !!(state.np.pending || state.np.validating);
  }

  function isNuevaFreshResult() {
    var np = state.np;
    if (!np.validation || np.pending || np.validating || np.reading || np.saving) return false;
    return np.resultSig === currentNuevaSig();
  }

  function isNuevaFreshValid() {
    if (!isNuevaFreshResult()) return false;
    var v = state.np.validation;
    if (v.valida !== true || typeof v.tsv !== "string" || !v.tsv) return false;
    return collectNuevaRows().localErrors.length === 0;
  }

  /* ---------- foto + compresión en el navegador ---------- */

  function isImageFile(file) {
    var type = String((file && file.type) || "").toLowerCase();
    var name = String((file && file.name) || "").toLowerCase();
    if (/^image\/(jpe?g|png|webp|heic|heif|gif|bmp|avif)$/.test(type)) return true;
    if (type && !/^image\//.test(type)) return false;
    return /\.(jpe?g|png|webp|heic|heif|gif|bmp|avif)$/.test(name);
  }

  function formatPhotoSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return "0 MB";
    if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
    return (n / (1024 * 1024)).toFixed(1).replace(".", ",") + " MB";
  }

  // Redimensiona y recomprime la foto en el propio móvil/ordenador (quita el EXIF,
  // la deja en JPEG a ~2200 px y ~0,85 de calidad para que el envío sea ligero).
  function compressPhotoFile(file) {
    return new Promise(function (resolve, reject) {
      var url;
      try {
        url = URL.createObjectURL(file);
      } catch (e) {
        reject(new Error("No se pudo abrir la foto."));
        return;
      }
      var img = new Image();
      img.onload = function () {
        try {
          var w0 = img.naturalWidth || img.width;
          var h0 = img.naturalHeight || img.height;
          if (!w0 || !h0) throw new Error("La foto no tiene un tamaño válido.");
          var steps = [
            { max: 2200, q: 0.85 },
            { max: 1800, q: 0.8 },
            { max: 1500, q: 0.78 },
            { max: 1200, q: 0.72 },
          ];
          var limit = 6800000;
          var last = null;
          for (var i = 0; i < steps.length; i++) {
            var st = steps[i];
            var scale = Math.min(1, st.max / Math.max(w0, h0));
            var w = Math.max(1, Math.round(w0 * scale));
            var h = Math.max(1, Math.round(h0 * scale));
            var canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            var ctx = canvas.getContext("2d");
            if (!ctx) throw new Error("Este navegador no puede procesar la foto.");
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            var dataUrl = canvas.toDataURL("image/jpeg", st.q);
            last = { dataUrl: dataUrl, width: w, height: h, bytes: Math.round((dataUrl.length * 3) / 4) };
            if (dataUrl.length <= limit) break;
          }
          if (!last || last.dataUrl.indexOf("data:image/jpeg") !== 0 || last.dataUrl.length < 200) {
            throw new Error("No se pudo preparar la foto. Prueba con otra imagen.");
          }
          if (last.dataUrl.length > 6900000) {
            throw new Error("La foto sigue siendo demasiado grande. Prueba con una foto algo más pequeña.");
          }
          try {
            URL.revokeObjectURL(url);
          } catch (e2) {}
          resolve(last);
        } catch (err) {
          try {
            URL.revokeObjectURL(url);
          } catch (e3) {}
          reject(err);
        }
      };
      img.onerror = function () {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {}
        reject(new Error("No se pudo leer la imagen. Usa una foto JPG o PNG (o conviértela antes)."));
      };
      img.src = url;
    });
  }

  function showReadError(message) {
    var np = state.np;
    np.readError = message || "";
    $("np-read-error-text").textContent = message || "";
    $("np-read-error").hidden = !message;
  }

  /* ---------- leer la foto con IA ---------- */

  async function handlePhotoFile(file) {
    var np = state.np;
    if (!np.data || np.reading || np.saving || np.success) return;
    if (!isImageFile(file)) {
      showReadError("Ese archivo no es una foto. Usa una imagen JPG, PNG o WebP.");
      return;
    }
    if (file.size && file.size > 30 * 1024 * 1024) {
      showReadError("La foto es demasiado grande (máximo ~30 MB).");
      return;
    }
    showReadError("");
    np.reading = true;
    np.stage = "prepare";
    syncNuevaControls();
    var compressed;
    try {
      compressed = await compressPhotoFile(file);
    } catch (err) {
      if (state.np !== np)
        return; // la sesión se cerró mientras se preparaba la foto
      np.reading = false;
      np.stage = "";
      showReadError(err && err.message ? err.message : "No se pudo preparar la foto.");
      syncNuevaControls();
      return;
    }
    if (state.np !== np || !np.data || !np.reading) return;
    clearNuevaRowsForNewPhoto();
    np.photo = {
      dataUrl: compressed.dataUrl,
      width: compressed.width,
      height: compressed.height,
      bytes: compressed.bytes,
      name: String(file.name || "foto").slice(0, 80),
    };
    np.reading = false;
    np.stage = "";
    syncNuevaControls();
    await readPaperFromPhoto();
  }

  async function readPaperFromPhoto() {
    var np = state.np;
    if (!np.data || !np.photo || np.saving || np.reading) return;
    var group = $("np-group").value;
    var eventName = $("np-event").value;
    if (!group || !eventName) {
      showReadError("Elige el grupo y la prueba antes de subir la foto.");
      syncNuevaControls();
      return;
    }
    np.reading = true;
    np.stage = "read";
    showReadError("");
    syncNuevaControls();
    var photoRef = np.photo;
    try {
      var out = await postTrainerAction(
        "/api/entrenador/leer-papel",
        { group: group, event: eventName, image: photoRef.dataUrl },
        READ_TIMEOUT_MS,
        "La IA está tardando demasiado en leer la foto. Inténtalo de nuevo en unos segundos."
      );
      if (state.np !== np || np.photo !== photoRef) return;
      var data = out.data;
      if (!out.ok || !data || data.ok === false) {
        var msg = (data && typeof data.error === "string" && data.error) || "No se pudo leer la foto (HTTP " + out.status + ").";
        if (out.status === 404) {
          msg =
            "El Worker todavía no ofrece la lectura de fotos. Sube la versión 8 de rmr-club-ia.js a Cloudflare y pulsa «Reintentar».";
        }
        throw new Error(msg);
      }
      if (!Array.isArray(data.corredores)) throw new Error("La respuesta de la IA no trae corredores. Inténtalo de nuevo.");
      np.reading = false;
      np.stage = "";
      if (group !== $("np-group").value || eventName !== $("np-event").value) {
        syncNuevaControls();
        return;
      }
      applyPaperReading(data, { group: group, event: eventName });
    } catch (err) {
      if (state.np !== np || np.photo !== photoRef) return;
      np.reading = false;
      np.stage = "";
      if (err && err.auth) {
        lockOut(err.message);
        return;
      }
      showReadError(err && err.message ? err.message : "No se pudo leer la foto. Inténtalo de nuevo.");
    } finally {
      if (state.np === np) {
        if (np.photo === photoRef && np.reading) {
          np.reading = false;
          np.stage = "";
        }
        if (np.data) syncNuevaControls();
      }
    }
  }

  function applyPaperReading(data, ctx) {
    var np = state.np;
    var is5k = currentNuevaIs5k();
    var maxSeries = Number(np.data && np.data.maxSeries) > 0 ? Number(np.data.maxSeries) : 6;
    var list = Array.isArray(data.corredores) ? data.corredores : [];
    var maxLen = 2;
    list.forEach(function (c) {
      var n = c && Array.isArray(c.series) ? c.series.length : 0;
      if (n > maxLen) maxLen = n;
    });
    var cols = is5k ? 2 : Math.min(maxSeries, Math.max(2, maxLen));
    np.rows = [];
    list.forEach(function (c) {
      var item = c && typeof c === "object" ? c : {};
      var series = [];
      if (Array.isArray(item.series)) {
        for (var i = 0; i < item.series.length; i++) {
          var v = item.series[i];
          series.push(String(v == null ? "" : v).trim().slice(0, 12));
        }
      }
      if (is5k) {
        if (series.length === 0) series = ["", ""];
        else if (series.length === 1) series = ["", series[0]];
        else series = [series[0] || "", series[1] || ""];
      } else {
        series = series.slice(0, cols);
        while (series.length < cols) series.push("");
      }
      np.rows.push(
        newNuevaRow({
          nombre: typeof item.nombre === "string" ? item.nombre : "",
          nombrePapel: typeof item.nombrePapel === "string" ? item.nombrePapel : "",
          series: series,
          duda: item.duda === true,
          nota: typeof item.nota === "string" ? item.nota : "",
          sugerencias: Array.isArray(item.sugerencias) ? item.sugerencias : [],
          fuera: Array.isArray(item.fuera) ? item.fuera : [],
        })
      );
    });
    np.cols = cols;
    np.readAvisos = Array.isArray(data.avisos) ? data.avisos.slice() : [];
    np.readTitulo = typeof data.titulo === "string" ? data.titulo : "";
    np.readPrueba = typeof data.pruebaLeida === "string" ? data.pruebaLeida : "";
    np.validation = null;
    np.resultSig = "";
    np.localErrors = [];
    np.verifyError = "";
    np.saveError = "";
    np.pending = false;
    np.validating = false;
    clearTimeout(np.timer);
    np.reqId++;
    rebuildNuevaGrid();
    if (np.rows.length) onNuevaChanged({ immediate: true });
    else syncNuevaControls();
    try {
      if (np.rows.length && window.matchMedia && window.matchMedia("(max-width: 760px)").matches) {
        $("np-grid-card").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    } catch (e) {}
  }

  /* ---------- rejilla dinámica ---------- */

  function rebuildNuevaGrid() {
    var np = state.np;
    var data = np.data;
    var card = $("np-grid-card");
    var thead = $("np-thead");
    var tbody = $("np-tbody");
    thead.innerHTML = "";
    tbody.innerHTML = "";
    var group = $("np-group").value;
    var event = currentNuevaEvent();
    if (!data || !event || !group || !np.rows.length || np.success) {
      card.hidden = true;
      syncNuevaControls();
      return;
    }
    var is5k = currentNuevaIs5k();
    var maxSeries = Number(data.maxSeries) > 0 ? Number(data.maxSeries) : 6;
    var cols = is5k ? 2 : Math.min(maxSeries, Math.max(2, Number(np.cols) || 2));
    np.cols = cols;
    np.rows.forEach(function (row) {
      if (!Array.isArray(row.series)) row.series = [];
      while (row.series.length < cols) row.series.push("");
      if (row.series.length > cols) row.series = row.series.slice(0, cols);
    });

    var runners = groupRunnersFor(group);
    var runnerNames = runners.map(function (r) {
      return r.nombre;
    });
    var hiddenByName = {};
    runners.forEach(function (r) {
      hiddenByName[r.nombre] = r.oculto === true;
    });
    var othersAll = rosterOthersFor(group);

    $("np-grid-sub").textContent =
      group +
      " · " +
      event.nombre +
      " · " +
      np.rows.length +
      (np.rows.length === 1 ? " corredor leído de la foto" : " corredores leídos de la foto") +
      ". Cambia un nombre en la lista, corrige un tiempo o quita quien no corresponda: se comprueba solo. Si alguien vino de otro grupo, elígelo en «Otros grupos (invitados)» y se guardará en su grupo; si es nuevo, en «Nuevo corredor».";

    var headRow = document.createElement("tr");
    var thRunner = document.createElement("th");
    thRunner.scope = "col";
    thRunner.className = "np-runner";
    thRunner.textContent = "Corredor";
    headRow.appendChild(thRunner);
    for (var c = 0; c < cols; c++) {
      var th = document.createElement("th");
      th.scope = "col";
      th.textContent = nuevaSplitFor(c, is5k);
      headRow.appendChild(th);
    }
    var thAct = document.createElement("th");
    thAct.scope = "col";
    thAct.className = "np-row-actions";
    thAct.setAttribute("aria-label", "Quitar corredor");
    headRow.appendChild(thAct);
    thead.appendChild(headRow);

    np.rows.forEach(function (row, idx) {
      var tr = document.createElement("tr");
      tr.dataset.row = row.id;
      var thName = document.createElement("th");
      thName.scope = "row";
      thName.className = "np-runner";

      var sel = document.createElement("select");
      sel.className = "np-name";
      sel.dataset.row = row.id;
      sel.setAttribute("aria-label", "Corredor de la fila " + (idx + 1));
      var ph = document.createElement("option");
      ph.value = "";
      ph.textContent = row.nombrePapel ? "Elige corredor… (papel: " + row.nombrePapel + ")" : "Elige corredor…";
      sel.appendChild(ph);

      var addOption = function (parent, name, oculto) {
        var opt = document.createElement("option");
        opt.value = name;
        opt.textContent = name + (oculto ? " (oculto)" : "");
        if (row.nuevo !== true && !row.grupo && row.nombre === name) opt.selected = true;
        parent.appendChild(opt);
      };
      var addGuestOption = function (parent, r) {
        var opt = document.createElement("option");
        opt.value = guestKey(r.nombre, r.grupo);
        opt.textContent = r.nombre + " · " + r.grupo + (r.oculto === true ? " (oculto)" : "");
        if (row.nuevo !== true && row.grupo === r.grupo && row.nombre === r.nombre) opt.selected = true;
        parent.appendChild(opt);
      };
      var inGroup = !!row.nombre && !row.grupo && runnerNames.indexOf(row.nombre) !== -1;
      var sug = (row.sugerencias || []).filter(function (n) {
        return runnerNames.indexOf(n) !== -1 && n !== row.nombre;
      });
      if (!row.nombre && row.nuevo !== true && sug.length) {
        var gSug = document.createElement("optgroup");
        gSug.label = "Sugerencias";
        sug.forEach(function (n) {
          addOption(gSug, n, hiddenByName[n]);
        });
        sel.appendChild(gSug);
        var gRest = document.createElement("optgroup");
        gRest.label = "Resto del grupo";
        runnerNames.forEach(function (n) {
          if (sug.indexOf(n) === -1) addOption(gRest, n, hiddenByName[n]);
        });
        sel.appendChild(gRest);
      } else {
        runnerNames.forEach(function (n) {
          addOption(sel, n, hiddenByName[n]);
        });
      }
      if (othersAll.length) {
        // Invitados puntuales: primero la pareja nombre+grupo que la lectura de la foto
        // dejó fuera del grupo; después el resto (no ocultos y, al final, ocultos).
        var fueraRank = {};
        var fueraNameRank = {};
        var fueraSeq = 0;
        (row.fuera || []).forEach(function (f) {
          if (!f || !f.nombre) return;
          if (f.grupo) {
            var fk = guestKey(f.nombre, f.grupo);
            if (!(fk in fueraRank)) fueraRank[fk] = fueraSeq++;
          } else if (!(f.nombre in fueraNameRank)) {
            fueraNameRank[f.nombre] = fueraSeq++;
          }
        });
        var rankOf = function (r) {
          var k = guestKey(r.nombre, r.grupo);
          if (k in fueraRank) return fueraRank[k];
          if (r.nombre in fueraNameRank) return fueraNameRank[r.nombre];
          return -1;
        };
        var others = othersAll.slice().sort(function (a, b) {
          var ra = rankOf(a);
          var rb = rankOf(b);
          if ((ra >= 0) !== (rb >= 0)) return ra >= 0 ? -1 : 1;
          if (ra >= 0 && ra !== rb) return ra - rb;
          var ha = a.oculto === true ? 1 : 0;
          var hb = b.oculto === true ? 1 : 0;
          if (ha !== hb) return ha - hb;
          var byName = String(a.nombre).localeCompare(String(b.nombre), "es");
          if (byName) return byName;
          var byGroup = String(a.grupo).localeCompare(String(b.grupo), "es");
          if (byGroup) return byGroup;
          return (a.order - b.order) || (a.groupOrder - b.groupOrder);
        });
        var gOther = document.createElement("optgroup");
        gOther.label = "Otros grupos (invitados)";
        others.forEach(function (r) {
          addGuestOption(gOther, r);
        });
        sel.appendChild(gOther);
      }
      var hasGuestOpt =
        !!row.grupo &&
        othersAll.some(function (r) {
          return r.nombre === row.nombre && r.grupo === row.grupo;
        });
      if (row.nombre && row.nuevo !== true && !inGroup && !hasGuestOpt) {
        var extra = document.createElement("option");
        if (row.grupo) {
          extra.value = guestKey(row.nombre, row.grupo);
          extra.textContent = row.nombre + " · " + row.grupo;
        } else {
          extra.value = row.nombre;
          extra.textContent = row.nombre + " (no está en este grupo)";
        }
        extra.selected = true;
        sel.appendChild(extra);
      }
      var optNew = document.createElement("option");
      optNew.value = "__nuevo__";
      optNew.textContent = "➕ Nuevo corredor (no está en Corredores)…";
      if (row.nuevo === true) optNew.selected = true;
      sel.appendChild(optNew);
      sel.value = row.nuevo === true ? "__nuevo__" : row.grupo ? guestKey(row.nombre, row.grupo) : row.nombre || "";
      thName.appendChild(sel);
      if (row.nuevo === true) {
        var newName = document.createElement("input");
        newName.type = "text";
        newName.className = "np-new-name";
        newName.dataset.row = row.id;
        newName.maxLength = 80;
        newName.placeholder = "Nombre del corredor nuevo";
        newName.setAttribute("autocomplete", "off");
        newName.setAttribute("autocapitalize", "words");
        newName.setAttribute("spellcheck", "false");
        newName.setAttribute("aria-label", "Nombre del corredor nuevo de la fila " + (idx + 1));
        newName.value = row.nombre || "";
        thName.appendChild(newName);
      }

      var meta = document.createElement("div");
      meta.className = "np-row-meta";
      var hasMeta = false;
      var papelText = "";
      if (row.nombre && row.nombrePapel && personKeyLite(row.nombrePapel) !== personKeyLite(row.nombre)) {
        papelText = "Papel: «" + row.nombrePapel + "»";
      }
      if (papelText) {
        var papel = document.createElement("span");
        papel.className = "np-papel";
        papel.textContent = papelText;
        meta.appendChild(papel);
        hasMeta = true;
      }
      if (row.nuevo === true && String(row.nombre || "").trim()) {
        var nuevoNote = document.createElement("span");
        nuevoNote.className = "np-nuevo";
        nuevoNote.textContent = "Nuevo · no está en Corredores";
        meta.appendChild(nuevoNote);
        hasMeta = true;
      }
      var guestText = guestMetaText(row);
      if (guestText) {
        var guestNote = document.createElement("span");
        guestNote.className = "np-grupo";
        guestNote.textContent = guestText;
        meta.appendChild(guestNote);
        hasMeta = true;
      }
      if (row.duda || row.nota) {
        var duda = document.createElement("span");
        duda.className = "np-duda";
        duda.textContent = (row.duda ? "La IA duda" : "Nota de la IA") + (row.nota ? ": " + row.nota : " al leer esta fila");
        meta.appendChild(duda);
        hasMeta = true;
      }
      var badge = document.createElement("span");
      badge.className = "np-badge";
      badge.dataset.badge = row.id;
      badge.hidden = true;
      meta.appendChild(badge);
      meta.hidden = !hasMeta;
      thName.appendChild(meta);
      tr.appendChild(thName);

      for (var c2 = 0; c2 < cols; c2++) {
        var td = document.createElement("td");
        var input = document.createElement("input");
        input.type = "text";
        input.className = "np-input";
        input.setAttribute("inputmode", "text");
        input.setAttribute("autocomplete", "off");
        input.setAttribute("autocapitalize", "off");
        input.setAttribute("spellcheck", "false");
        input.maxLength = 8;
        input.placeholder = "–";
        input.dataset.row = row.id;
        input.dataset.col = String(c2);
        input.value = row.series[c2] || "";
        input.setAttribute("aria-label", nuevaSplitFor(c2, is5k) + " de " + (row.nombre || row.nombrePapel || "la fila " + (idx + 1)));
        td.appendChild(input);
        tr.appendChild(td);
      }

      var tdAct = document.createElement("td");
      tdAct.className = "np-row-actions";
      var del = document.createElement("button");
      del.type = "button";
      del.className = "np-row-del";
      del.dataset.row = row.id;
      del.setAttribute("aria-label", "Quitar " + (row.nombre || row.nombrePapel || "esta fila"));
      del.title = "Quitar corredor";
      del.textContent = "×";
      tdAct.appendChild(del);
      tr.appendChild(tdAct);

      tbody.appendChild(tr);
    });
    card.hidden = false;
    syncNuevaControls();
  }

  /* ---------- validación automática ---------- */

  function clearValidationMarks() {
    var tbody = $("np-tbody");
    if (!tbody) return;
    var i;
    var invalids = tbody.querySelectorAll(".np-invalid");
    for (i = 0; i < invalids.length; i++) invalids[i].classList.remove("np-invalid");
    var badRows = tbody.querySelectorAll("tr.np-row-invalid");
    for (i = 0; i < badRows.length; i++) badRows[i].classList.remove("np-row-invalid");
    var badges = tbody.querySelectorAll(".np-badge");
    for (i = 0; i < badges.length; i++) {
      badges[i].hidden = true;
      badges[i].textContent = "";
      badges[i].className = "np-badge";
      badges[i].title = "";
      refreshRowMeta(badges[i].parentNode);
    }
  }

  function refreshRowMeta(meta) {
    if (!meta || !meta.children) return;
    var any = false;
    for (var i = 0; i < meta.children.length; i++) {
      var child = meta.children[i];
      if (!child.hidden && child.textContent) {
        any = true;
        break;
      }
    }
    meta.hidden = !any;
  }

  function applyValidationMarks() {
    var np = state.np;
    var tbody = $("np-tbody");
    clearValidationMarks();
    if (!tbody || !isNuevaFreshResult()) return;
    var v = np.validation;
    var is5k = currentNuevaIs5k();
    var errors = (np.localErrors || []).concat(Array.isArray(v && v.errores) ? v.errores : []);
    var byId = {};
    np.rows.forEach(function (r) {
      byId[r.id] = r;
    });
    var markRow = function (id) {
      var tr = tbody.querySelector('tr[data-row="' + id + '"]');
      if (tr) tr.classList.add("np-row-invalid");
    };
    var markName = function (id) {
      var sel = tbody.querySelector('select.np-name[data-row="' + id + '"]');
      if (sel) sel.classList.add("np-invalid");
      var newInput = tbody.querySelector('input.np-new-name[data-row="' + id + '"]');
      if (newInput) newInput.classList.add("np-invalid");
    };
    errors.forEach(function (e) {
      if (!e) return;
      if (e.rowId && byId[e.rowId]) {
        // Error local de una fila concreta: se marca solo esa fila (aunque haya otra
        // persona con el mismo nombre en otro grupo).
        markRow(e.rowId);
        markName(e.rowId);
        return;
      }
      if (!e.runner) return;
      var runnerKey = String(e.runner).trim().toLowerCase();
      var eGroup = e.grupo ? String(e.grupo).trim().toLowerCase() : "";
      np.rows.forEach(function (row) {
        if (!row.nombre || String(row.nombre).trim().toLowerCase() !== runnerKey) return;
        if (eGroup && rowDestGroup(row).toLowerCase() !== eGroup) return;
        if (e.split) {
          var col = colForSplit(e.split, is5k);
          if (col >= 0 && col < np.cols) {
            var inp = tbody.querySelector('input.np-input[data-row="' + row.id + '"][data-col="' + col + '"]');
            if (inp) inp.classList.add("np-invalid");
            return;
          }
        }
        markRow(row.id);
        markName(row.id);
      });
    });
    (v.porCorredor || []).forEach(function (p) {
      var b = npPatternBadge(p && p.patron);
      if (!b) return;
      var pGroup = p && p.grupo ? String(p.grupo).trim().toLowerCase() : "";
      np.rows.forEach(function (row) {
        if (row.nombre !== p.nombre) return;
        if (pGroup && rowDestGroup(row).toLowerCase() !== pGroup) return;
        var el = tbody.querySelector('.np-badge[data-badge="' + row.id + '"]');
        if (!el) return;
        el.hidden = false;
        el.className = "np-badge " + b.cls;
        el.textContent = b.text;
        el.title = p.patron ? "Mejor: " + p.patron.mejorSerie + " (" + p.patron.mejorTiempo + ")" : "";
        refreshRowMeta(el.parentNode);
      });
    });
  }

  function npPatternBadge(pattern) {
    if (!pattern) return null;
    var tendencia = pattern.tendencia;
    if (tendencia === "de menos a más" && pattern.ultimaEsLaMejor) {
      return {
        cls: "ok",
        text: pattern.progresionLimpia ? "De menos a más · progresión limpia" : "De menos a más · última la mejor",
      };
    }
    if (tendencia === "de menos a más") {
      return {
        cls: "warn",
        text: "Acaba mejor · bache final (mejor " + pattern.mejorSerie + " " + pattern.mejorTiempo + ")",
      };
    }
    if (tendencia === "similar") {
      return { cls: "neutral", text: "Similar" + (pattern.bacheFinal ? " · bache final" : "") };
    }
    return { cls: "bad", text: "De más a menos" + (pattern.bacheFinal ? " · bache final" : "") };
  }

  // Actualiza solo la nota de la fila (nombre leído del papel y duda de la IA)
  // cuando se cambia el corredor en la lista, sin reconstruir la rejilla.
  function renderNuevaRowMeta(row) {
    var tr = $("np-tbody").querySelector('tr[data-row="' + row.id + '"]');
    var meta = tr ? tr.querySelector(".np-row-meta") : null;
    if (!meta) return;
    var badge = meta.querySelector(".np-badge");
    var old = meta.querySelectorAll(".np-papel, .np-duda, .np-nuevo, .np-grupo");
    for (var i = 0; i < old.length; i++) old[i].remove();
    var hasMeta = false;
    var papelText = "";
    if (row.nombre && row.nombrePapel && personKeyLite(row.nombrePapel) !== personKeyLite(row.nombre)) {
      papelText = "Papel: «" + row.nombrePapel + "»";
    }
    if (papelText) {
      var papel = document.createElement("span");
      papel.className = "np-papel";
      papel.textContent = papelText;
      meta.insertBefore(papel, badge || null);
      hasMeta = true;
    }
    if (row.nuevo === true && String(row.nombre || "").trim()) {
      var nuevoNote = document.createElement("span");
      nuevoNote.className = "np-nuevo";
      nuevoNote.textContent = "Nuevo · no está en Corredores";
      meta.insertBefore(nuevoNote, badge || null);
      hasMeta = true;
    }
    var guestText = guestMetaText(row);
    if (guestText) {
      var guestNote = document.createElement("span");
      guestNote.className = "np-grupo";
      guestNote.textContent = guestText;
      meta.insertBefore(guestNote, badge || null);
      hasMeta = true;
    }
    if (row.duda || row.nota) {
      var duda = document.createElement("span");
      duda.className = "np-duda";
      duda.textContent = (row.duda ? "La IA duda" : "Nota de la IA") + (row.nota ? ": " + row.nota : " al leer esta fila");
      meta.insertBefore(duda, badge || null);
      hasMeta = true;
    }
    refreshRowMeta(meta);
  }

  // Cambia una fila entre corredor de Corredores y corredor nuevo (sin reconstruir la
  // rejilla, para no perder el foco ni lo escrito en los tiempos).
  function refreshNuevaRowRunner(row) {
    var tbody = $("np-tbody");
    var tr = tbody ? tbody.querySelector('tr[data-row="' + row.id + '"]') : null;
    if (!tr) return;
    var sel = tr.querySelector("select.np-name");
    if (sel) {
      sel.value = row.nuevo === true ? "__nuevo__" : row.grupo ? guestKey(row.nombre, row.grupo) : row.nombre || "";
      sel.classList.remove("np-invalid");
    }
    var old = tr.querySelector("input.np-new-name");
    if (row.nuevo === true) {
      if (!old) {
        var holder = tr.querySelector("th.np-runner") || tr.querySelector(".np-runner");
        var inp = document.createElement("input");
        inp.type = "text";
        inp.className = "np-new-name";
        inp.dataset.row = row.id;
        inp.maxLength = 80;
        inp.placeholder = "Nombre del corredor nuevo";
        inp.setAttribute("autocomplete", "off");
        inp.setAttribute("autocapitalize", "words");
        inp.setAttribute("spellcheck", "false");
        inp.setAttribute("aria-label", "Nombre del corredor nuevo");
        inp.value = row.nombre || "";
        if (holder) {
          var meta = holder.querySelector(".np-row-meta");
          holder.insertBefore(inp, meta || null);
        }
      } else {
        old.classList.remove("np-invalid");
        if (old.value !== (row.nombre || "")) old.value = row.nombre || "";
      }
    } else if (old) {
      old.remove();
    }
    renderNuevaRowMeta(row);
  }

  function onNuevaChanged(opts) {
    var np = state.np;
    if (!np.data) return;
    clearTimeout(np.timer);
    np.reqId++;
    np.pending = true;
    np.validating = false;
    np.validation = null;
    np.resultSig = "";
    np.localErrors = [];
    np.verifyError = "";
    np.saveError = "";
    $("np-save-error").hidden = true;
    $("np-verify-error").hidden = true;
    clearValidationMarks();
    syncNuevaControls();
    np.timer = setTimeout(runNuevaValidation, opts && opts.immediate ? 0 : 600);
  }

  async function runNuevaValidation() {
    var np = state.np;
    if (!np.data || np.reading || np.saving) return;
    var base = nuevaRequestBase();
    var built = collectNuevaRows();
    np.localErrors = built.localErrors;
    var group = base.group;
    if (!base.season || !base.quarter || !base.month || !group || !base.event || (!built.rows.length && !built.localErrors.length)) {
      np.pending = false;
      np.validating = false;
      np.validation = null;
      np.resultSig = "";
      syncNuevaControls();
      return;
    }
    var request = {
      season: base.season,
      quarter: base.quarter,
      month: base.month,
      group: group,
      event: base.event,
      rows: built.rows,
    };
    var sig = JSON.stringify(request);
    var reqId = ++np.reqId;
    np.pending = false;
    np.validating = true;
    np.verifyError = "";
    syncNuevaControls();
    try {
      var out = await postTrainerAction(
        "/api/entrenador/validar-prueba",
        request,
        NUEVA_TIMEOUT_MS,
        "La comprobación está tardando demasiado. Inténtalo de nuevo."
      );
      if (state.np !== np || reqId !== np.reqId) return;
      var data = out.data;
      if (!out.ok || !data || data.ok === false) {
        var msg = (data && typeof data.error === "string" && data.error) || "No se pudieron comprobar los tiempos (HTTP " + out.status + ").";
        if (out.status === 404) {
          msg = "El Worker todavía no ofrece la validación de la nueva prueba. Sube la versión 8 de rmr-club-ia.js a Cloudflare.";
        }
        throw new Error(msg);
      }
      np.validation = data;
      np.resultSig = sig;
    } catch (err) {
      if (state.np !== np || reqId !== np.reqId) return;
      if (err && err.auth) {
        np.validating = false;
        lockOut(err.message);
        return;
      }
      np.validation = null;
      np.resultSig = "";
      np.verifyError = err && err.message ? err.message : "No se pudieron comprobar los tiempos.";
    } finally {
      if (state.np === np && reqId === np.reqId) {
        np.validating = false;
        np.pending = false;
        syncNuevaControls();
      }
    }
  }

  /* ---------- estado, TSV y copia ---------- */

  function npHeaderLine() {
    var data = state.np.data || {};
    var cols = Array.isArray(data.columnas) && data.columnas.length === 8 ? data.columnas : DEFAULT_COLUMNS;
    return cols.join("\t");
  }

  function nuevaCopyText() {
    if (!isNuevaFreshValid()) return "";
    var text = state.np.validation.tsv;
    if ($("np-header").checked) text = npHeaderLine() + "\n" + text;
    return text;
  }

  function updateNuevaTsvPreview() {
    var text = nuevaCopyText();
    $("np-tsv").textContent = text;
    $("np-tsv").hidden = !text;
    $("np-details-empty").hidden = !!text;
  }

  function nuevaCopyBaseLabel() {
    var result = state.np.validation;
    var n = result && Array.isArray(result.filas) ? result.filas.length : 0;
    return n && isNuevaFreshValid() ? "Copiar filas (" + n + ")" : "Copiar filas";
  }

  function setNuevaCopyLabel(text) {
    var span = $("np-copy").querySelector("span");
    if (span) span.textContent = text;
  }

  function renderReadNotes() {
    var np = state.np;
    var box = $("np-read-notes");
    if (np.success || (!np.readAvisos.length && !np.readTitulo)) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.innerHTML = "";
    var strong = document.createElement("strong");
    strong.textContent = np.readAvisos.length ? "Avisos de la lectura" : "Papel leído";
    box.appendChild(strong);
    var ul = document.createElement("ul");
    if (np.readTitulo) {
      var liT = document.createElement("li");
      liT.textContent = "Cabecera del papel: «" + np.readTitulo + "».";
      ul.appendChild(liT);
    }
    np.readAvisos.forEach(function (a) {
      var li = document.createElement("li");
      li.textContent = String(a);
      ul.appendChild(li);
    });
    box.appendChild(ul);
    box.hidden = false;
  }

  function renderNuevaSuccess() {
    var np = state.np;
    var card = $("np-success");
    var photoCard = $("np-photo-card");
    var gridCard = $("np-grid-card");
    if (!np.success) {
      card.hidden = true;
      photoCard.hidden = false;
      return false;
    }
    var s = np.success;
    var req = np.successRequest || {};
    var d = s.destino || {};
    var gruposDest = Array.isArray(d.grupos) && d.grupos.length ? d.grupos.slice() : [d.grupo || req.group || ""];
    var destParts = [
      d.temporada || req.season || "",
      "Trimestre " + (d.trimestre || req.quarter || ""),
      d.mes || req.month || "",
      gruposDest.join(" / "),
      d.prueba || req.event || "",
    ];
    var guardadas = Number.isFinite(Number(s.guardadas)) ? Number(s.guardadas) : Array.isArray(s.filas) ? s.filas.length : 0;
    var omitidas = Number.isFinite(Number(s.omitidas)) ? Number(s.omitidas) : 0;
    var corredores = Number.isFinite(Number(s.corredores)) ? Number(s.corredores) : 0;
    var text =
      "Guardado en la hoja: " +
      guardadas +
      (guardadas === 1 ? " fila" : " filas") +
      " de " +
      corredores +
      (corredores === 1 ? " corredor" : " corredores") +
      " en Resultados (" +
      destParts.join(" · ") +
      ").";
    if (omitidas > 0) {
      text +=
        " " +
        omitidas +
        (omitidas === 1 ? " fila ya estaba y no se duplicó." : " filas ya estaban y no se duplicaron.");
    }
    $("np-success-title").textContent = "Guardado en la hoja";
    $("np-success-text").textContent = text;
    card.hidden = false;
    photoCard.hidden = true;
    gridCard.hidden = true;
    $("np-read-notes").hidden = true;
    return true;
  }

  function renderValidation() {
    var np = state.np;
    var data = np.data;
    if (!data) return;
    var group = $("np-group").value;
    var event = currentNuevaEvent();
    var hasRows = np.rows.length > 0 && !!event && !!group && !np.success;
    var pending = isNuevaPending();
    var fresh = isNuevaFreshResult();
    var valid = isNuevaFreshValid();
    var v = np.validation;
    var localErrors = Array.isArray(np.localErrors) ? np.localErrors : [];
    var errors = [];
    var warnings = [];
    if (hasRows && !pending && !np.verifyError) {
      errors = localErrors.slice();
      if (fresh && v && Array.isArray(v.errores)) errors = errors.concat(v.errores);
      if (fresh && v && Array.isArray(v.avisos)) warnings = v.avisos;
    }

    var statusBox = $("np-status");
    statusBox.classList.remove("np-status-ok", "np-status-bad");
    var spinner = $("np-status-spinner");
    var title = "";
    var sub = "";
    spinner.hidden = true;
    if (pending) {
      title = "Comprobando…";
      spinner.hidden = false;
    } else if (np.verifyError) {
      title = "No se pudo comprobar";
      statusBox.classList.add("np-status-bad");
    } else if (valid) {
      title = "Todo listo";
      statusBox.classList.add("np-status-ok");
      var res = (v && v.resumen) || {};
      var filas = Number.isFinite(Number(res.filas)) ? Number(res.filas) : 0;
      var corrs = Number.isFinite(Number(res.corredores)) ? Number(res.corredores) : 0;
      sub =
        filas +
        (filas === 1 ? " fila" : " filas") +
        " de " +
        corrs +
        (corrs === 1 ? " corredor" : " corredores") +
        (data.guardarEnHoja ? " listas para guardar en la hoja." : " listas para copiar y pegar en la hoja.");
    } else if (errors.length) {
      title = errors.length + (errors.length === 1 ? " cosa por corregir" : " cosas por corregir");
      statusBox.classList.add("np-status-bad");
    } else {
      title = "Revisa los tiempos";
    }
    $("np-status-title").textContent = title;
    $("np-status-sub").textContent = sub;
    $("np-status-sub").hidden = !sub;
    $("np-status-spinner").hidden = spinner.hidden;

    var errBox = $("np-errors");
    errBox.innerHTML = "";
    if (errors.length) {
      var strong = document.createElement("strong");
      strong.textContent = errors.length === 1 ? "Corrige esto" : "Corrige estas " + errors.length + " cosas";
      errBox.appendChild(strong);
      var ul = document.createElement("ul");
      errors.forEach(function (e) {
        var li = document.createElement("li");
        li.textContent = typeof e === "string" ? e : String((e && e.mensaje) || "");
        ul.appendChild(li);
      });
      errBox.appendChild(ul);
      errBox.hidden = false;
    } else {
      errBox.hidden = true;
    }

    var warnBox = $("np-warnings");
    warnBox.innerHTML = "";
    if (warnings.length) {
      var strongW = document.createElement("strong");
      strongW.textContent = warnings.length === 1 ? "Aviso" : "Avisos";
      warnBox.appendChild(strongW);
      var ulW = document.createElement("ul");
      warnings.forEach(function (w) {
        var li = document.createElement("li");
        li.textContent = typeof w === "string" ? w : String((w && w.mensaje) || "");
        ulW.appendChild(li);
      });
      warnBox.appendChild(ulW);
      warnBox.hidden = false;
    } else {
      warnBox.hidden = true;
    }

    $("np-verify-error").hidden = !np.verifyError;
    $("np-verify-error-text").textContent = np.verifyError || "";
    $("np-save-error").hidden = !np.saveError;
    $("np-save-error").textContent = np.saveError || "";

    var guardar = data.guardarEnHoja === true;
    var saveBtn = $("np-save");
    var copyBtn = $("np-copy");
    saveBtn.hidden = !guardar;
    saveBtn.disabled = !guardar || !valid || np.saving || np.reading;
    var saveSpan = saveBtn.querySelector("span");
    if (saveSpan) saveSpan.textContent = np.saving ? "Guardando…" : "Guardar en la hoja";
    copyBtn.disabled = !valid || np.saving || np.reading;
    if (guardar) copyBtn.classList.remove("primary");
    else copyBtn.classList.add("primary");
    if (!copyBtn._copied) setNuevaCopyLabel(nuevaCopyBaseLabel());

    var hint = $("np-save-hint");
    hint.hidden = false;
    hint.textContent = guardar
      ? "Se guarda directamente en la pestaña Resultados de tu hoja de Google. Si algo no cuadra, no se escribe nada."
      : "El guardado directo en la hoja no está configurado en el Worker: copia las filas y pégalas en la pestaña Resultados (mira COMO-ACTIVAR-ANALISIS-IA.md).";

    $("np-header-wrap").hidden = !valid;
    updateNuevaTsvPreview();
    var sin = fresh && v && Array.isArray(v.sinTiempos) ? v.sinTiempos : [];
    var sinEl = $("np-sin");
    if (sin.length) {
      sinEl.textContent = "Sin tiempos en este envío (" + sin.length + "): " + sin.join(", ") + ".";
      sinEl.hidden = false;
    } else {
      sinEl.textContent = "";
      sinEl.hidden = true;
    }

    applyValidationMarks();
    renderReadNotes();
    renderNuevaSuccess();
  }

  function updateNuevaDestino() {
    var np = state.np;
    var el = $("np-destino");
    if (!np.data) {
      el.hidden = true;
      return;
    }
    var parts = [
      $("np-season").value || "temporada…",
      "Trimestre " + ($("np-quarter").value || "…"),
      $("np-month").value || "mes…",
      $("np-group").value || "Grupo…",
      $("np-event").value || "Prueba…",
    ];
    el.textContent = "Se guardará en Resultados: " + parts.join(" · ");
    el.hidden = false;
  }

  function updateNuevaPhotoUi() {
    var np = state.np;
    var data = np.data;
    var ready = !!(data && $("np-group").value && $("np-event").value && !np.reading && !np.saving && !np.success);
    var hasPhoto = !!np.photo;
    $("np-drop-empty").hidden = hasPhoto;
    $("np-preview-wrap").hidden = !hasPhoto;
    $("np-pick").disabled = !ready;
    $("np-change").disabled = !ready;
    $("np-read-again").hidden = !(hasPhoto && !np.reading && !np.saving && !np.rows.length && !np.success);
    $("np-read-again").disabled = !ready;
    $("np-drop").classList.toggle("np-drop-disabled", !ready && !hasPhoto);
    $("np-drop-title").textContent = ready
      ? "Arrastra aquí la foto o elige una"
      : !data
        ? "Cargando…"
        : "Elige arriba el grupo, la prueba y el mes";
    if (hasPhoto) {
      if ($("np-preview").getAttribute("src") !== np.photo.dataUrl) $("np-preview").src = np.photo.dataUrl;
      var meta = np.photo.width + "×" + np.photo.height + " · " + formatPhotoSize(np.photo.bytes);
      $("np-preview-meta").textContent = (np.photo.name ? np.photo.name + " · " : "") + meta;
    } else {
      $("np-preview").removeAttribute("src");
      $("np-preview-meta").textContent = "";
    }
    $("np-reading").hidden = !np.reading;
    $("np-reading-text").textContent =
      np.stage === "prepare" ? "Preparando la foto…" : "La IA está leyendo la foto… puede tardar unos segundos.";
  }

  function updateNuevaAddUi() {
    var np = state.np;
    var data = np.data;
    var sel = $("np-add-select");
    var group = $("np-group").value;
    var event = currentNuevaEvent();
    var busy = !data || np.loading || np.reading || np.saving;
    var hasGrid = !!(data && group && event && np.rows.length && !np.success);
    var runners = groupRunnersFor(group);
    var others = rosterOthersFor(group);
    var groupKey = String(group || "").trim().toLowerCase();
    var used = {};
    np.rows.forEach(function (r) {
      if (r.nuevo === true || !r.nombre) return;
      var rg = r.grupo ? String(r.grupo).trim().toLowerCase() : groupKey;
      used[rg + "|" + String(r.nombre).trim().toLowerCase()] = true;
    });
    sel.innerHTML = "";
    var ph = document.createElement("option");
    ph.value = "";
    ph.textContent = runners.length ? "Elige corredor…" : "Añade un corredor…";
    sel.appendChild(ph);
    var addReal = function (parent, r, label, value, usedKey) {
      var opt = document.createElement("option");
      opt.value = value;
      var taken = !!used[usedKey];
      opt.textContent = label + (r.oculto === true ? " (oculto)" : "") + (taken ? " · ya añadido" : "");
      if (taken) opt.disabled = true;
      parent.appendChild(opt);
    };
    runners.forEach(function (r) {
      addReal(sel, r, r.nombre, r.nombre, groupKey + "|" + String(r.nombre).trim().toLowerCase());
    });
    if (others.length) {
      var gOther = document.createElement("optgroup");
      gOther.label = "Otros grupos (invitados)";
      others
        .slice()
        .sort(function (a, b) {
          var ha = a.oculto === true ? 1 : 0;
          var hb = b.oculto === true ? 1 : 0;
          if (ha !== hb) return ha - hb;
          var byName = String(a.nombre).localeCompare(String(b.nombre), "es");
          if (byName) return byName;
          var byGroup = String(a.grupo).localeCompare(String(b.grupo), "es");
          if (byGroup) return byGroup;
          return (a.order - b.order) || (a.groupOrder - b.groupOrder);
        })
        .forEach(function (r) {
          addReal(
            gOther,
            r,
            r.nombre + " · " + r.grupo,
            guestKey(r.nombre, r.grupo),
            String(r.grupo).trim().toLowerCase() + "|" + String(r.nombre).trim().toLowerCase()
          );
        });
      sel.appendChild(gOther);
    }
    var optNew = document.createElement("option");
    optNew.value = "__nuevo__";
    optNew.textContent = "➕ Nuevo corredor (no está en Corredores)…";
    sel.appendChild(optNew);
    sel.value = "";
    sel.disabled = busy || !hasGrid;
    var btn = $("np-add-series");
    var is5k = currentNuevaIs5k();
    var maxSeries = Number(data && data.maxSeries) > 0 ? Number(data.maxSeries) : 6;
    btn.hidden = is5k || !hasGrid;
    btn.disabled = busy || !hasGrid || np.cols >= maxSeries;
    btn.title = "Ahora hay " + np.cols + " series (máximo " + maxSeries + ")";
  }

  function clearNuevaRowsForNewPhoto() {
    var np = state.np;
    clearTimeout(np.timer);
    np.reqId++;
    np.photoSeq++;
    np.rows = [];
    np.cols = 2;
    np.readAvisos = [];
    np.readTitulo = "";
    np.readPrueba = "";
    np.validation = null;
    np.resultSig = "";
    np.localErrors = [];
    np.pending = false;
    np.validating = false;
    np.verifyError = "";
    np.saveError = "";
    np.success = null;
    np.successRequest = null;
    $("np-thead").innerHTML = "";
    $("np-tbody").innerHTML = "";
    $("np-save-error").hidden = true;
    $("np-verify-error").hidden = true;
  }

  function clearNuevaFlow(keepPhoto) {
    var np = state.np;
    clearTimeout(np.timer);
    np.reqId++;
    np.photoSeq++;
    np.rows = [];
    np.cols = 2;
    np.readAvisos = [];
    np.readTitulo = "";
    np.readPrueba = "";
    np.validation = null;
    np.resultSig = "";
    np.localErrors = [];
    np.pending = false;
    np.validating = false;
    np.reading = false;
    np.stage = "";
    np.verifyError = "";
    np.saveError = "";
    np.readError = "";
    np.success = null;
    np.successRequest = null;
    if (!keepPhoto) np.photo = null;
    $("np-thead").innerHTML = "";
    $("np-tbody").innerHTML = "";
    $("np-read-error").hidden = true;
    $("np-read-error-text").textContent = "";
    $("np-save-error").hidden = true;
    $("np-save-error").textContent = "";
    $("np-verify-error").hidden = true;
    $("np-success-text").textContent = "";
    $("np-grid-card").hidden = true;
    syncNuevaControls();
  }

  function syncNuevaControls() {
    var np = state.np;
    var data = np.data;
    var busy = !!(np.reading || np.saving);
    var has = !!data && !np.loading && !busy;
    var selectIds = ["np-group", "np-event", "np-month", "np-season", "np-quarter"];
    for (var i = 0; i < selectIds.length; i++) {
      var sel = $(selectIds[i]);
      sel.disabled = !has || sel.options.length === 0;
    }
    var controls = $("np-tbody").querySelectorAll("input.np-input, input.np-new-name, select.np-name, button.np-row-del");
    for (var j = 0; j < controls.length; j++) controls[j].disabled = busy || !data;
    $("np-clear").disabled = busy || !data || (!np.photo && !np.rows.length);
    $("np-again").disabled = false;
    updateNuevaDestino();
    updateNuevaPhotoUi();
    updateNuevaAddUi();
    renderValidation();
  }

  /* ---------- guardar en la hoja / copiar ---------- */

  async function saveNuevaToSheet() {
    var np = state.np;
    if (!np.data || !np.data.guardarEnHoja || np.saving || np.reading) return;
    if (!isNuevaFreshValid()) return;
    if (collectNuevaRows().localErrors.length) return;
    var request = currentNuevaRequest();
    np.saving = true;
    np.saveError = "";
    $("np-save-error").hidden = true;
    syncNuevaControls();
    try {
      var out = await postTrainerAction(
        "/api/entrenador/guardar-prueba",
        request,
        SAVE_TIMEOUT_MS,
        "El guardado está tardando demasiado. Inténtalo de nuevo en unos segundos."
      );
      if (state.np !== np) return;
      var data = out.data;
      if (!out.ok || !data || data.ok === false) {
        var msg = (data && typeof data.error === "string" && data.error) || "No se pudo guardar en la hoja (HTTP " + out.status + ").";
        if (data && data.code === "GUARDAR_NO_CONFIGURADO" && np.data) np.data.guardarEnHoja = false;
        throw new Error(msg);
      }
      np.saving = false;
      np.success = data;
      np.successRequest = request;
      np.saveError = "";
      syncNuevaControls();
      try {
        $("np-success").scrollIntoView({ behavior: "smooth", block: "start" });
      } catch (e) {}
    } catch (err) {
      if (state.np !== np) return;
      np.saving = false;
      if (err && err.auth) {
        lockOut(err.message);
        return;
      }
      np.saveError = err && err.message ? err.message : "No se pudo guardar en la hoja. Inténtalo de nuevo.";
      syncNuevaControls();
      try {
        $("np-save-error").scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (e2) {}
    }
  }

  async function copyNueva() {
    var text = nuevaCopyText();
    if (!text) return;
    var ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      try {
        var area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "-1000px";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand("copy");
        document.body.removeChild(area);
      } catch (e) {
        ok = false;
      }
    }
    var btn = $("np-copy");
    btn._copied = true;
    setNuevaCopyLabel(ok ? "¡Copiado!" : "No se pudo copiar");
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(
      function () {
        btn._copied = false;
        setNuevaCopyLabel(nuevaCopyBaseLabel());
      },
      ok ? 2000 : 2800
    );
  }

  async function loadNuevaPrueba() {
    if (state.np.loading) return;
    state.np.loading = true;
    state.np.data = null;
    state.np.reading = false;
    state.np.saving = false;
    clearTimeout(state.np.timer);
    state.np.reqId++;
    $("np-error").hidden = true;
    $("np-retry").hidden = true;
    $("np-workspace").hidden = true;
    $("np-error-text").textContent = "";
    $("np-loading-text").textContent = "Cargando listas oficiales de la hoja…";
    $("np-loading").hidden = false;
    setSelectMessage("np-month", "Cargando…");
    setSelectMessage("np-season", "Cargando…");
    setSelectMessage("np-quarter", "Cargando…");
    setSelectMessage("np-group", "Cargando grupos…");
    setSelectMessage("np-event", "Cargando pruebas…");
    try {
      var res = await fetchWithTimeout(
        apiUrl("/api/entrenador/nueva-prueba"),
        {
          method: "GET",
          headers: { Accept: "application/json", "X-Trainer-Key": state.key },
        },
        OPTIONS_TIMEOUT_MS
      );
      var data = await readJson(res);
      if (res.status === 401) {
        state.np.loading = false;
        lockOut((data && typeof data.error === "string" && data.error) || "Clave de entrenador incorrecta.");
        return;
      }
      if (!res.ok || !data || data.ok === false) {
        var detail =
          data && typeof data.error === "string" && data.error
            ? data.error
            : "No se pudieron cargar las listas oficiales (HTTP " + res.status + ").";
        if (res.status === 404) {
          detail =
            "El Worker todavía no ofrece la pestaña «Nueva prueba». Sube la versión 8 de rmr-club-ia.js a Cloudflare y pulsa «Reintentar».";
        }
        throw new Error(detail);
      }
      if (
        !Array.isArray(data.events) ||
        !Array.isArray(data.groups) ||
        !Array.isArray(data.roster) ||
        !Array.isArray(data.months)
      ) {
        throw new Error("Respuesta no válida del servidor de análisis.");
      }
      state.np.data = data;
      state.np.loading = false;
      $("np-loading").hidden = true;
      fillNuevaSelects(data);
      $("np-workspace").hidden = false;
      clearNuevaFlow(false);
    } catch (err) {
      state.np.loading = false;
      state.np.data = null;
      $("np-loading").hidden = true;
      $("np-workspace").hidden = true;
      $("np-error-text").textContent =
        (err && err.message ? err.message : "No se pudieron cargar las listas oficiales.") + " Pulsa «Reintentar» en unos segundos.";
      $("np-retry").hidden = false;
      $("np-error").hidden = false;
      setSelectMessage("np-month", "No disponible");
      setSelectMessage("np-season", "No disponible");
      setSelectMessage("np-quarter", "No disponible");
      setSelectMessage("np-group", "No disponible");
      setSelectMessage("np-event", "No disponible");
    }
  }

  /* ---------- eventos de la pestaña «Nueva prueba» ---------- */

  function openPhotoPicker() {
    var np = state.np;
    if (!np.data || np.reading || np.saving || !$("np-group").value || !$("np-event").value) return;
    try {
      $("np-file").click();
    } catch (e) {}
  }

  function onNuevaGroupChange() {
    var np = state.np;
    var value = $("np-group").value;
    if (value === np.lastGroup) return;
    if (np.rows.length) {
      var ok = window.confirm("Cambiar de grupo borrará lo leído de la foto (la foto se mantiene para volver a leerla). ¿Seguir?");
      if (!ok) {
        $("np-group").value = np.lastGroup;
        return;
      }
      np.lastGroup = value;
      clearNuevaFlow(true);
      return;
    }
    np.lastGroup = value;
    syncNuevaControls();
  }

  function onNuevaEventChange() {
    var np = state.np;
    var value = $("np-event").value;
    if (value === np.lastEvent) return;
    if (np.rows.length) {
      var ok = window.confirm("Cambiar de prueba borrará lo leído de la foto (la foto se mantiene para volver a leerla). ¿Seguir?");
      if (!ok) {
        $("np-event").value = np.lastEvent;
        return;
      }
      np.lastEvent = value;
      clearNuevaFlow(true);
      return;
    }
    np.lastEvent = value;
    syncNuevaControls();
  }

  function onNuevaMonthChange() {
    var quarter = naturalQuarter($("np-month").value);
    var select = $("np-quarter");
    for (var i = 0; i < select.options.length; i++) {
      if (select.options[i].value === quarter) {
        select.value = quarter;
        break;
      }
    }
    onNuevaChanged();
  }

  function bindNuevaTab() {
    $("np-season").addEventListener("change", function () {
      onNuevaChanged();
    });
    $("np-quarter").addEventListener("change", function () {
      onNuevaChanged();
    });
    $("np-month").addEventListener("change", onNuevaMonthChange);
    $("np-group").addEventListener("change", onNuevaGroupChange);
    $("np-event").addEventListener("change", onNuevaEventChange);

    $("np-tbody").addEventListener("input", function (event) {
      var target = event.target;
      if (!target || !target.classList) return;
      if (target.classList.contains("np-new-name")) {
        var nrow = findNuevaRow(target.dataset.row);
        if (!nrow) return;
        nrow.nuevo = true;
        nrow.grupo = "";
        nrow.nombre = target.value;
        target.classList.remove("np-invalid");
        renderNuevaRowMeta(nrow);
        onNuevaChanged();
        return;
      }
      if (!target.classList.contains("np-input")) return;
      var row = findNuevaRow(target.dataset.row);
      if (!row) return;
      var col = Number(target.dataset.col);
      if (col >= 0 && col < state.np.cols) row.series[col] = target.value;
      target.classList.remove("np-invalid");
      onNuevaChanged();
    });
    $("np-tbody").addEventListener("change", function (event) {
      var target = event.target;
      if (!target || !target.classList) return;
      if (target.classList.contains("np-new-name")) {
        var nrow = findNuevaRow(target.dataset.row);
        if (!nrow) return;
        nrow.nuevo = true;
        nrow.grupo = "";
        nrow.nombre = target.value;
        renderNuevaRowMeta(nrow);
        onNuevaChanged({ immediate: true });
        return;
      }
      if (!target.classList.contains("np-name")) return;
      var row = findNuevaRow(target.dataset.row);
      if (!row) return;
      var value = target.value || "";
      if (value === "__nuevo__") {
        if (row.nuevo !== true) {
          // Al pasar a «Nuevo corredor» se propone lo que había en el papel (si lo hay).
          var prefill = String(row.nombrePapel || "").replace(/\s+/g, " ").trim();
          row.nombre = prefill;
        }
        row.nuevo = true;
        row.grupo = "";
        refreshNuevaRowRunner(row);
        onNuevaChanged({ immediate: true });
        var newInput = $("np-tbody").querySelector('input.np-new-name[data-row="' + row.id + '"]');
        if (newInput) {
          try {
            newInput.focus();
            newInput.select();
          } catch (e) {}
        }
        return;
      }
      var guest = parseGuestKey(value);
      row.nuevo = false;
      if (guest) {
        row.nombre = guest.nombre;
        row.grupo = guest.grupo;
      } else {
        row.nombre = value;
        row.grupo = "";
      }
      refreshNuevaRowRunner(row);
      onNuevaChanged();
    });
    $("np-tbody").addEventListener("click", function (event) {
      var target = event.target;
      var del = target && target.closest ? target.closest("button.np-row-del") : null;
      if (!del) return;
      var np = state.np;
      if (np.reading || np.saving) return;
      var id = del.dataset.row;
      np.rows = np.rows.filter(function (r) {
        return r.id !== id;
      });
      if (!np.rows.length) {
        clearTimeout(np.timer);
        np.reqId++;
        np.validation = null;
        np.resultSig = "";
        np.localErrors = [];
        np.pending = false;
        np.validating = false;
        np.verifyError = "";
        np.saveError = "";
      }
      rebuildNuevaGrid();
      if (np.rows.length) onNuevaChanged();
    });
    $("np-tbody").addEventListener("keydown", function (event) {
      if (event.key !== "Enter") return;
      var target = event.target;
      if (!target || !target.classList || !target.classList.contains("np-input")) return;
      event.preventDefault();
      var all = $("np-tbody").querySelectorAll("input.np-input");
      for (var i = 0; i < all.length; i++) {
        if (all[i] === target) {
          if (all[i + 1]) {
            try {
              all[i + 1].focus();
              all[i + 1].select();
            } catch (e) {}
          }
          break;
        }
      }
    });

    $("np-add-select").addEventListener("change", function () {
      var np = state.np;
      var name = this.value;
      this.value = "";
      if (!name || !np.data || np.reading || np.saving) return;
      var row;
      if (name === "__nuevo__") {
        row = newNuevaRow({ nombre: "", nuevo: true, series: [] });
      } else {
        var guest = parseGuestKey(name);
        if (guest) {
          if (
            np.rows.some(function (r) {
              return r.nuevo !== true && r.nombre === guest.nombre && r.grupo === guest.grupo;
            })
          )
            return;
          row = newNuevaRow({ nombre: guest.nombre, grupo: guest.grupo, series: [] });
        } else {
          var groupNow = $("np-group").value;
          var runner = null;
          var groupList = groupRunnersFor(groupNow);
          for (var gi = 0; gi < groupList.length; gi++) {
            if (groupList[gi].nombre === name) {
              runner = groupList[gi];
              break;
            }
          }
          if (!runner) runner = rosterRunnerByName(name);
          if (!runner) return;
          if (
            np.rows.some(function (r) {
              return r.nuevo !== true && r.nombre === name && !r.grupo;
            })
          )
            return;
          row = newNuevaRow({ nombre: name, series: [] });
        }
      }
      np.rows.push(row);
      rebuildNuevaGrid();
      onNuevaChanged({ immediate: true });
      var focusSel =
        row.nuevo === true ? 'input.np-new-name[data-row="' + row.id + '"]' : 'input.np-input[data-row="' + row.id + '"][data-col="0"]';
      var focusEl = $("np-tbody").querySelector(focusSel);
      if (focusEl) {
        try {
          focusEl.focus();
        } catch (e) {}
      }
    });
    $("np-add-series").addEventListener("click", function () {
      var np = state.np;
      var data = np.data;
      if (!data || np.reading || np.saving || currentNuevaIs5k()) return;
      var maxSeries = Number(data.maxSeries) > 0 ? Number(data.maxSeries) : 6;
      if (np.cols >= maxSeries) return;
      np.cols += 1;
      np.rows.forEach(function (row) {
        while (row.series.length < np.cols) row.series.push("");
      });
      rebuildNuevaGrid();
    });

    $("np-pick").addEventListener("click", function (event) {
      event.stopPropagation();
      openPhotoPicker();
    });
    $("np-change").addEventListener("click", function (event) {
      event.stopPropagation();
      openPhotoPicker();
    });
    $("np-drop-empty").addEventListener("click", function (event) {
      if (event.target && event.target.closest && event.target.closest("#np-pick")) return;
      openPhotoPicker();
    });
    $("np-read-again").addEventListener("click", function () {
      readPaperFromPhoto();
    });
    $("np-file").addEventListener("change", function () {
      var files = this.files;
      var file = files && files[0];
      this.value = "";
      if (file) handlePhotoFile(file);
    });
    $("np-drop").addEventListener("dragover", function (event) {
      var np = state.np;
      if (!np.data || np.reading || np.saving || !$("np-group").value || !$("np-event").value) return;
      event.preventDefault();
      $("np-drop").classList.add("np-drop-over");
    });
    $("np-drop").addEventListener("dragleave", function () {
      $("np-drop").classList.remove("np-drop-over");
    });
    $("np-drop").addEventListener("drop", function (event) {
      $("np-drop").classList.remove("np-drop-over");
      var np = state.np;
      if (!np.data || np.reading || np.saving) return;
      event.preventDefault();
      var files = event.dataTransfer && event.dataTransfer.files;
      if (files && files[0]) handlePhotoFile(files[0]);
    });
    document.addEventListener("paste", function (event) {
      var np = state.np;
      if (!np.data || np.reading || np.saving || np.success) return;
      if ($("panel-nueva").hidden || $("ia-main").hidden) return;
      var target = event.target;
      var tag = target && target.tagName ? String(target.tagName).toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      var items = event.clipboardData && event.clipboardData.items;
      if (!items) return;
      for (var i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf("image/") === 0) {
          var file = items[i].getAsFile();
          if (file) {
            event.preventDefault();
            handlePhotoFile(file);
          }
          return;
        }
      }
    });
    document.addEventListener("dragover", function (event) {
      if ($("panel-nueva").hidden || $("ia-main").hidden) return;
      if (event.dataTransfer && event.dataTransfer.types && Array.prototype.indexOf.call(event.dataTransfer.types, "Files") !== -1) {
        event.preventDefault();
      }
    });
    document.addEventListener("drop", function (event) {
      if ($("panel-nueva").hidden || $("ia-main").hidden) return;
      if ($("np-drop").contains(event.target)) return;
      if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) event.preventDefault();
    });

    $("np-clear").addEventListener("click", function () {
      var np = state.np;
      if (np.reading || np.saving) return;
      if ((np.photo || np.rows.length) && !window.confirm("¿Borrar la foto y lo leído para empezar de nuevo?")) return;
      clearNuevaFlow(false);
    });
    $("np-again").addEventListener("click", function () {
      clearNuevaFlow(false);
      try {
        $("np-pick").focus();
      } catch (e) {}
    });
    $("np-save").addEventListener("click", saveNuevaToSheet);
    $("np-copy").addEventListener("click", copyNueva);
    $("np-header").addEventListener("change", updateNuevaTsvPreview);
    $("np-verify-retry").addEventListener("click", function () {
      if (isNuevaPending()) return;
      onNuevaChanged({ immediate: true });
    });
    $("np-retry").addEventListener("click", function () {
      if (state.np.loading) return;
      state.np.data = null;
      loadNuevaPrueba();
    });
  }

  /* ------------------------------------------------------------------ resultados */

  function showPanelLoading(panel, message) {
    var ids = PANELS[panel];
    $(ids.error).hidden = true;
    $(ids.result).hidden = true;
    $(ids.loadingText).textContent = message;
    $(ids.loading).hidden = false;
  }

  function showPanelError(panel, message) {
    var ids = PANELS[panel];
    $(ids.loading).hidden = true;
    $(ids.result).hidden = true;
    $(ids.errorText).textContent = message;
    $(ids.error).hidden = false;
  }

  function clearPanelFeedback(panel) {
    var ids = PANELS[panel];
    $(ids.loading).hidden = true;
    $(ids.error).hidden = true;
    $(ids.result).hidden = true;
    state.results[panel] = null;
  }

  function resetCopyButton(panel) {
    var btn = $(PANELS[panel].copy);
    var label = btn.querySelector("span");
    if (label) label.textContent = "Copiar";
  }

  function renderResult(panel, title, text, meta) {
    var ids = PANELS[panel];
    state.results[panel] = { title: title, text: text, meta: meta };
    $(ids.loading).hidden = true;
    $(ids.error).hidden = true;
    $(ids.title).textContent = title;
    $(ids.text).innerHTML = renderAiText(text);
    $(ids.meta).textContent = meta;
    $(ids.result).hidden = false;
    resetCopyButton(panel);
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function inlineMarkdown(text) {
    return escapeHtml(text)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/__(.+?)__/g, "<strong>$1</strong>");
  }

  // Convierte el texto de Gemini (párrafos, **negritas**, listas con guiones y encabezados) en HTML seguro.
  function renderAiText(text) {
    var lines = String(text || "")
      .replace(/\r\n?/g, "\n")
      .split("\n");
    var html = "";
    var listItems = [];
    var inList = false;

    function flushList() {
      if (!inList) return;
      html +=
        "<ul>" +
        listItems
          .map(function (li) {
            return "<li>" + li + "</li>";
          })
          .join("") +
        "</ul>";
      listItems = [];
      inList = false;
    }

    lines.forEach(function (raw) {
      var line = raw.trim();
      if (!line) {
        flushList();
        return;
      }
      var bullet = line.match(/^[-*•]\s+(.*)$/);
      if (bullet) {
        inList = true;
        listItems.push(inlineMarkdown(bullet[1]));
        return;
      }
      flushList();
      var heading = line.match(/^#{1,4}\s+(.*)$/);
      if (heading) {
        html += "<h3>" + inlineMarkdown(heading[1]) + "</h3>";
        return;
      }
      // Línea que es solo un título en negrita: **Evolución** o **Evolución:**
      if (/^\*\*[^*]+\*\*:?$/.test(line)) {
        html += "<h3>" + inlineMarkdown(line.replace(/:$/, "")) + "</h3>";
        return;
      }
      html += "<p>" + inlineMarkdown(line) + "</p>";
    });
    flushList();
    return html;
  }

  async function copyPanelText(panel) {
    var item = state.results[panel];
    if (!item) return;
    var ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(item.text);
        ok = true;
      }
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      try {
        var area = document.createElement("textarea");
        area.value = item.text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "-1000px";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand("copy");
        document.body.removeChild(area);
      } catch (e) {
        ok = false;
      }
    }
    var btn = $(PANELS[panel].copy);
    var label = btn.querySelector("span");
    if (label) label.textContent = ok ? "¡Copiado!" : "No se pudo copiar";
    clearTimeout(btn._copyTimer);
    if (ok) {
      btn._copyTimer = setTimeout(function () {
        resetCopyButton(panel);
      }, 2000);
    }
  }

  function formatNow() {
    try {
      return new Date().toLocaleString("es-ES", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch (e) {
      return "ahora";
    }
  }

  function metaLine(count, countLabel, data, fromBrowser) {
    var parts = [];
    if (count > 0 && countLabel) parts.push(count + " " + countLabel);
    parts.push(
      fromBrowser
        ? "Resultado guardado en tu navegador (al día)"
        : data.cached
          ? "Resultado guardado en caché"
          : "Generado ahora con Gemini"
    );
    parts.push("Datos de la hoja del club · " + formatNow());
    return parts.join(" · ");
  }

  // Petición de análisis del panel con la caché del navegador:
  // - Si ya hay un análisis guardado para esa prueba/grupo, se manda su fingerprint.
  // - El Worker responde unchanged:true si no hay cambios (sin llamar a Gemini) y se
  //   muestra el texto guardado; si hay pruebas o datos nuevos, devuelve el análisis
  //   nuevo y se guarda en el navegador.
  async function runWithLocalCache(path, body, storeKey, apply) {
    var saved = readLocalResult(storeKey);
    var payload = {};
    Object.keys(body).forEach(function (k) {
      payload[k] = body[k];
    });
    if (saved && saved.fingerprint) payload.fingerprint = saved.fingerprint;
    var data = await postTrainer(path, payload);
    var meta = data.meta || {};
    if (data.unchanged === true) {
      if (!saved) throw new Error("El servidor no devolvió texto. Inténtalo de nuevo.");
      writeLocalResult(storeKey, {
        text: saved.text,
        meta: meta,
        fingerprint: saved.fingerprint,
        savedAt: saved.savedAt || Date.now(),
      });
      apply(saved.text, meta, data, true);
      return;
    }
    if (typeof data.text !== "string" || !data.text.trim()) {
      throw new Error("El servidor no devolvió texto. Inténtalo de nuevo.");
    }
    writeLocalResult(storeKey, {
      text: data.text,
      meta: meta,
      fingerprint: typeof data.fingerprint === "string" ? data.fingerprint : "",
      savedAt: Date.now(),
    });
    apply(data.text, meta, data, false);
  }

  /* ------------------------------------------------------------------ acciones */

  function splitSelectValue(raw) {
    var sep = String(raw || "").indexOf("||");
    if (sep < 0) return null;
    return { month: raw.slice(0, sep), event: raw.slice(sep + 2) };
  }

  async function runTest(tipo) {
    if (state.busy.test || !state.options) return;
    var parsed = splitSelectValue($("test-select").value);
    if (!parsed) return;
    var isInforme = tipo === "informe";
    var heading = isInforme ? "Informe del test" : "Crónica para WhatsApp";
    var label = parsed.month + " · " + parsed.event;

    state.busy.test = tipo;
    syncButtons();
    showPanelLoading(
      "test",
      (isInforme ? "Redactando el informe" : "Redactando la crónica") + " de " + label + "…"
    );

    try {
      var storeKey = "test|" + tipo + "|" + parsed.month + "|" + parsed.event;
      await runWithLocalCache(
        "/api/test",
        {
          month: parsed.month,
          event: parsed.event,
          tipo: isInforme ? "informe" : "cronica",
        },
        storeKey,
        function (text, meta, data, fromBrowser) {
          var participantes = Number(meta.participantes);
          renderResult(
            "test",
            heading + " · " + (meta.titulo || label),
            text,
            metaLine(
              participantes > 0 ? participantes : 0,
              participantes === 1 ? "corredor" : "corredores",
              data,
              fromBrowser
            )
          );
        }
      );
    } catch (err) {
      if (err && err.auth) {
        lockOut(err.message);
        return;
      }
      showPanelError("test", err && err.message ? err.message : "No se pudo generar el análisis.");
    } finally {
      state.busy.test = null;
      syncButtons();
    }
  }

  async function runGrupo() {
    if (state.busy.grupo || !state.options) return;
    var parsed = splitSelectValue($("grupo-test-select").value);
    var group = $("grupo-select").value;
    if (!parsed) return;
    if (!group) {
      showPanelError("grupo", "Elige primero un grupo de la lista.");
      return;
    }
    var label = parsed.month + " · " + parsed.event;

    state.busy.grupo = true;
    syncButtons();
    showPanelLoading("grupo", "Analizando " + group + " en " + label + "…");

    try {
      var storeKey = "grupo|" + group + "|" + parsed.month + "|" + parsed.event;
      await runWithLocalCache(
        "/api/grupo",
        {
          month: parsed.month,
          event: parsed.event,
          group: group,
        },
        storeKey,
        function (text, meta, data, fromBrowser) {
          var participantes = Number(meta.participantes);
          renderResult(
            "grupo",
            (meta.grupo || group) + " · " + (meta.titulo || label),
            text,
            metaLine(
              participantes > 0 ? participantes : 0,
              participantes === 1 ? "corredor" : "corredores",
              data,
              fromBrowser
            )
          );
        }
      );
    } catch (err) {
      if (err && err.auth) {
        lockOut(err.message);
        return;
      }
      showPanelError("grupo", err && err.message ? err.message : "No se pudo generar el análisis.");
    } finally {
      state.busy.grupo = false;
      syncButtons();
    }
  }

  /* ------------------------------------------------------------------ pestañas */

  function setTab(tab) {
    if (TAB_ORDER.indexOf(tab) === -1) return;
    TAB_ORDER.forEach(function (name) {
      var selected = name === tab;
      var button = $("tab-" + name);
      button.setAttribute("aria-selected", selected ? "true" : "false");
      button.tabIndex = selected ? 0 : -1;
      $("panel-" + name).hidden = !selected;
    });
    if (tab === "nueva") ensureNuevaLoaded();
  }

  function bindTabs() {
    TAB_ORDER.forEach(function (name) {
      $("tab-" + name).addEventListener("click", function () {
        setTab(name);
      });
    });
    var tabs = document.querySelector(".ia-tabs");
    if (!tabs) return;
    tabs.addEventListener("keydown", function (event) {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      var current = "test";
      TAB_ORDER.forEach(function (name) {
        if ($("tab-" + name).getAttribute("aria-selected") === "true") current = name;
      });
      var index = TAB_ORDER.indexOf(current);
      var step = event.key === "ArrowRight" ? 1 : TAB_ORDER.length - 1;
      var next = TAB_ORDER[(index + step) % TAB_ORDER.length];
      event.preventDefault();
      setTab(next);
      $("tab-" + next).focus();
    });
  }

  /* ------------------------------------------------------------------ inicio */

  function init() {
    $("gate-form").addEventListener("submit", onGateSubmit);
    $("btn-salir").addEventListener("click", logout);
    bindTabs();

    $("btn-cronica").addEventListener("click", function () {
      runTest("cronica");
    });
    $("btn-informe").addEventListener("click", function () {
      runTest("informe");
    });
    $("btn-grupo").addEventListener("click", runGrupo);

    $("test-select").addEventListener("change", function () {
      clearPanelFeedback("test");
      syncButtons();
    });
    $("grupo-test-select").addEventListener("change", function () {
      clearPanelFeedback("grupo");
      syncButtons();
    });
    $("grupo-select").addEventListener("change", function () {
      clearPanelFeedback("grupo");
      syncButtons();
    });

    $("test-copy").addEventListener("click", function () {
      copyPanelText("test");
    });
    $("grupo-copy").addEventListener("click", function () {
      copyPanelText("grupo");
    });
    $("options-retry").addEventListener("click", loadOptions);

    // Nueva prueba
    bindNuevaTab();

    resetNuevaPanel();
    tryStoredKey();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
