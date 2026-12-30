/* Análisis IA · Runners Madrid Río
   Página estática que habla con el Cloudflare Worker «rmr-club-ia» (Google Sheets + Gemini).
   La clave de Gemini vive solo en el Worker: aquí no hay ningún secreto. */
(function () {
  "use strict";

  var DEFAULT_IA_URL = "https://rmr-club-ia.josegose2021.workers.dev";
  var ACCESS_STORAGE_KEY = "rmr_club_access_v1";
  var ACCESS_CODE = "RMR27";
  var OPTIONS_TIMEOUT_MS = 20000;
  var AI_TIMEOUT_MS = 75000;

  var PANEL_IDS = {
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
    corredor: {
      loading: "runner-loading",
      loadingText: "runner-loading-text",
      error: "runner-error",
      errorText: "runner-error-text",
      result: "runner-result",
      title: "runner-result-title",
      text: "runner-result-text",
      meta: "runner-result-meta",
      copy: "runner-copy",
    },
  };

  var state = {
    options: null,
    busy: { test: null, corredor: false },
    results: { test: null, corredor: null },
  };

  function $(id) {
    return document.getElementById(id);
  }

  function apiUrl(path) {
    var base = (typeof window.RMR_IA_URL === "string" && window.RMR_IA_URL) || DEFAULT_IA_URL;
    return String(base).replace(/\/+$/, "") + path;
  }

  function storageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (e) {
      /* almacenamiento no disponible: se pedirá el código en cada visita */
    }
  }

  /* ------------------------------------------------------------------ acceso */

  function readAccessFromUrl() {
    var params = new URLSearchParams(window.location.search);
    var code = params.get("acceso");
    if (!code) return false;
    if (code.trim().toUpperCase() !== ACCESS_CODE) return false;
    storageSet(ACCESS_STORAGE_KEY, "granted");
    params.delete("acceso");
    var qs = params.toString();
    try {
      window.history.replaceState(
        null,
        "",
        window.location.pathname + (qs ? "?" + qs : "") + window.location.hash
      );
    } catch (e) {
      /* sin historial: da igual, el código no es sensible */
    }
    return true;
  }

  function hasAccess() {
    return storageGet(ACCESS_STORAGE_KEY) === "granted";
  }

  function showGate() {
    $("ia-main").hidden = true;
    $("ia-gate").hidden = false;
    var input = $("gate-code");
    setTimeout(function () {
      try {
        input.focus();
      } catch (e) {}
    }, 30);
  }

  function showMain() {
    $("ia-gate").hidden = true;
    $("ia-main").hidden = false;
    if (!state.options) loadOptions();
  }

  function bindGate() {
    $("gate-form").addEventListener("submit", function (event) {
      event.preventDefault();
      var input = $("gate-code");
      var error = $("gate-error");
      var value = String(input.value || "").trim().toUpperCase();
      if (value === ACCESS_CODE) {
        storageSet(ACCESS_STORAGE_KEY, "granted");
        error.hidden = true;
        input.value = "";
        showMain();
        return;
      }
      error.textContent = value
        ? "Código incorrecto. Revisa el código que te pasó el entrenador."
        : "Escribe el código de acceso.";
      error.hidden = false;
      try {
        input.select();
      } catch (e) {}
    });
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
        throw new Error("El análisis está tardando demasiado. Inténtalo de nuevo en unos segundos.");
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

  async function postJson(path, body) {
    var res = await fetchWithTimeout(
      apiUrl(path),
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      },
      AI_TIMEOUT_MS
    );
    var data = await readJson(res);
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

  /* ------------------------------------------------------------------ carga inicial */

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
    var runnerSelect = $("runner-select");
    var testBusy = !!state.busy.test;
    var runnerBusy = !!state.busy.corredor;

    testSelect.disabled = !hasOptions || testBusy;
    $("btn-cronica").disabled = !hasOptions || testBusy || !testSelect.value;
    $("btn-informe").disabled = !hasOptions || testBusy || !testSelect.value;

    runnerSelect.disabled = !hasOptions || runnerBusy;
    $("btn-corredor").disabled = !hasOptions || runnerBusy || !runnerSelect.value;
  }

  function fillTestSelect(tests) {
    var select = $("test-select");
    select.innerHTML = "";
    if (!tests.length) {
      setSelectMessage("test-select", "No hay pruebas disponibles");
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
  }

  function fillRunnerSelect(runners) {
    var select = $("runner-select");
    select.innerHTML = "";
    var placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Elige un corredor/a…";
    select.appendChild(placeholder);
    runners.forEach(function (r) {
      var option = document.createElement("option");
      option.value = r.runner + "||" + r.group;
      option.textContent = r.runner + " · " + r.groupLabel;
      select.appendChild(option);
    });
    select.value = "";
  }

  async function loadOptions() {
    var errorBox = $("options-error");
    var errorText = $("options-error-text");
    errorBox.hidden = true;
    setSelectMessage("test-select", "Cargando pruebas…");
    setSelectMessage("runner-select", "Cargando corredores…");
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
            : "No se pudieron cargar las pruebas y los corredores (HTTP " + res.status + ")."
        );
      }
      if (!Array.isArray(data.tests) || !Array.isArray(data.runners)) {
        throw new Error("Respuesta no válida del servidor de análisis.");
      }
      state.options = data;
      if (data.season) $("season-label").textContent = data.season;
      fillTestSelect(data.tests);
      fillRunnerSelect(data.runners);
      syncButtons();
    } catch (err) {
      var base = err && err.message ? err.message : "No se pudieron cargar los datos.";
      errorText.textContent =
        base + " Si acabas de publicar el Worker, espera un minuto y pulsa «Reintentar».";
      errorBox.hidden = false;
      setSelectMessage("test-select", "No disponible");
      setSelectMessage("runner-select", "No disponible");
      syncButtons();
    }
  }

  /* ------------------------------------------------------------------ resultados */

  function showPanelLoading(panel, message) {
    var ids = PANEL_IDS[panel];
    $(ids.error).hidden = true;
    $(ids.result).hidden = true;
    $(ids.loadingText).textContent = message;
    $(ids.loading).hidden = false;
  }

  function showPanelError(panel, message) {
    var ids = PANEL_IDS[panel];
    $(ids.loading).hidden = true;
    $(ids.result).hidden = true;
    $(ids.errorText).textContent = message;
    $(ids.error).hidden = false;
  }

  function clearPanelFeedback(panel) {
    var ids = PANEL_IDS[panel];
    $(ids.loading).hidden = true;
    $(ids.error).hidden = true;
    $(ids.result).hidden = true;
    state.results[panel] = null;
  }

  function resetCopyButton(panel) {
    var btn = $(PANEL_IDS[panel].copy);
    var label = btn.querySelector("span");
    if (label) label.textContent = "Copiar";
  }

  function renderResult(panel, title, text, meta) {
    var ids = PANEL_IDS[panel];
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
      html += "<ul>" + listItems.map(function (li) { return "<li>" + li + "</li>"; }).join("") + "</ul>";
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
    var btn = $(PANEL_IDS[panel].copy);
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

  async function runTest(tipo) {
    if (state.busy.test || !state.options) return;
    var select = $("test-select");
    var raw = select.value;
    if (!raw) return;
    var sep = raw.indexOf("||");
    var month = raw.slice(0, sep);
    var event = raw.slice(sep + 2);
    var isInforme = tipo === "informe";
    var label = isInforme ? "Informe para el entrenador" : "Crónica para WhatsApp";

    state.busy.test = tipo;
    syncButtons();
    showPanelLoading(
      "test",
      (isInforme ? "Redactando el informe" : "Redactando la crónica") + " de " + month + " · " + event + "…"
    );

    try {
      var data = await postJson("/api/test", {
        month: month,
        event: event,
        tipo: isInforme ? "informe" : "cronica",
      });
      var participantes = data.meta && Number(data.meta.participantes);
      renderResult(
        "test",
        label + " · " + month + " · " + event,
        data.text,
        metaLine(participantes > 0 ? participantes : 0, participantes === 1 ? "corredor" : "corredores", data)
      );
    } catch (err) {
      showPanelError("test", err && err.message ? err.message : "No se pudo generar el análisis.");
    } finally {
      state.busy.test = null;
      syncButtons();
    }
  }

  async function runRunner() {
    if (state.busy.corredor || !state.options) return;
    var select = $("runner-select");
    var raw = select.value;
    if (!raw) {
      showPanelError("corredor", "Elige primero un corredor/a de la lista.");
      return;
    }
    var sep = raw.indexOf("||");
    var runner = raw.slice(0, sep);
    var group = raw.slice(sep + 2);

    state.busy.corredor = true;
    syncButtons();
    showPanelLoading("corredor", "Analizando las marcas de " + runner + "…");

    try {
      var data = await postJson("/api/corredor", { runner: runner, group: group });
      var meta = data.meta || {};
      var title = "Análisis de " + (meta.titulo || runner) + (meta.subtitulo ? " · " + meta.subtitulo : "");
      var pruebas = Number(meta.pruebas);
      renderResult(
        "corredor",
        title,
        data.text,
        metaLine(pruebas > 0 ? pruebas : 0, pruebas === 1 ? "prueba" : "pruebas", data)
      );
    } catch (err) {
      showPanelError("corredor", err && err.message ? err.message : "No se pudo generar el análisis.");
    } finally {
      state.busy.corredor = false;
      syncButtons();
    }
  }

  /* ------------------------------------------------------------------ pestañas */

  function setTab(tab) {
    if (tab !== "test" && tab !== "corredor") return;
    var isTest = tab === "test";
    $("tab-test").setAttribute("aria-selected", isTest ? "true" : "false");
    $("tab-corredor").setAttribute("aria-selected", isTest ? "false" : "true");
    $("panel-test").hidden = !isTest;
    $("panel-corredor").hidden = isTest;
  }

  function bindTabs() {
    $("tab-test").addEventListener("click", function () {
      setTab("test");
    });
    $("tab-corredor").addEventListener("click", function () {
      setTab("corredor");
    });
    var tabs = document.querySelector(".ia-tabs");
    if (!tabs) return;
    tabs.addEventListener("keydown", function (event) {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      var next = $("tab-test").getAttribute("aria-selected") === "true" ? "corredor" : "test";
      event.preventDefault();
      setTab(next);
      $(next === "test" ? "tab-test" : "tab-corredor").focus();
    });
  }

  /* ------------------------------------------------------------------ inicio */

  function init() {
    bindGate();
    bindTabs();

    $("btn-cronica").addEventListener("click", function () {
      runTest("cronica");
    });
    $("btn-informe").addEventListener("click", function () {
      runTest("informe");
    });
    $("btn-corredor").addEventListener("click", runRunner);

    $("test-select").addEventListener("change", function () {
      clearPanelFeedback("test");
      syncButtons();
    });
    $("runner-select").addEventListener("change", function () {
      clearPanelFeedback("corredor");
      syncButtons();
    });

    $("test-copy").addEventListener("click", function () {
      copyPanelText("test");
    });
    $("runner-copy").addEventListener("click", function () {
      copyPanelText("corredor");
    });
    $("options-retry").addEventListener("click", loadOptions);

    var granted = readAccessFromUrl() || hasAccess();
    if (granted) showMain();
    else showGate();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
