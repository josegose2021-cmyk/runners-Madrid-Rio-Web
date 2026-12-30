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
  }

  function resetPanels() {
    clearPanelFeedback("test");
    clearPanelFeedback("grupo");
    setSelectMessage("test-select", "Cargando pruebas…");
    setSelectMessage("grupo-test-select", "Cargando pruebas…");
    setSelectMessage("grupo-select", "Cargando grupos…");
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
    if (typeof data.text !== "string" || !data.text.trim()) {
      throw new Error("El servidor no devolvió texto. Inténtalo de nuevo.");
    }
    return data;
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

  function metaLine(count, countLabel, data) {
    var parts = [];
    if (count > 0 && countLabel) parts.push(count + " " + countLabel);
    parts.push(data.cached ? "Resultado guardado en caché" : "Generado ahora con Gemini");
    parts.push("Datos de la hoja del club · " + formatNow());
    return parts.join(" · ");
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
      var data = await postTrainer("/api/test", {
        month: parsed.month,
        event: parsed.event,
        tipo: isInforme ? "informe" : "cronica",
      });
      var meta = data.meta || {};
      var participantes = Number(meta.participantes);
      renderResult(
        "test",
        heading + " · " + (meta.titulo || label),
        data.text,
        metaLine(
          participantes > 0 ? participantes : 0,
          participantes === 1 ? "corredor" : "corredores",
          data
        )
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
      var data = await postTrainer("/api/grupo", {
        month: parsed.month,
        event: parsed.event,
        group: group,
      });
      var meta = data.meta || {};
      var participantes = Number(meta.participantes);
      renderResult(
        "grupo",
        (meta.grupo || group) + " · " + (meta.titulo || label),
        data.text,
        metaLine(
          participantes > 0 ? participantes : 0,
          participantes === 1 ? "corredor" : "corredores",
          data
        )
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
    if (tab !== "test" && tab !== "grupo") return;
    var isTest = tab === "test";
    $("tab-test").setAttribute("aria-selected", isTest ? "true" : "false");
    $("tab-grupo").setAttribute("aria-selected", isTest ? "false" : "true");
    $("panel-test").hidden = !isTest;
    $("panel-grupo").hidden = isTest;
  }

  function bindTabs() {
    $("tab-test").addEventListener("click", function () {
      setTab("test");
    });
    $("tab-grupo").addEventListener("click", function () {
      setTab("grupo");
    });
    var tabs = document.querySelector(".ia-tabs");
    if (!tabs) return;
    tabs.addEventListener("keydown", function (event) {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      var next = $("tab-test").getAttribute("aria-selected") === "true" ? "grupo" : "test";
      event.preventDefault();
      setTab(next);
      $(next === "test" ? "tab-test" : "tab-grupo").focus();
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

    tryStoredKey();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
