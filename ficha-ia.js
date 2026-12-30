/* Análisis IA dentro de la ficha del corredor · Runners Madrid Río
   Se carga en index.html (web principal). Observa cuándo se abre la ficha de un corredor
   (diálogo de Radix) e inyecta dentro un bloque «Análisis IA de tu evolución» que llama al
   Worker «rmr-club-ia» (POST /api/corredor). Solo usa los datos de ese corredor: sin rankings,
   sin comparaciones con otros corredores y sin medias de grupo. */
(function () {
  "use strict";

  var DEFAULT_IA_URL = "https://rmr-club-ia.josegose2021.workers.dev";
  var AI_TIMEOUT_MS = 75000;
  var INTRO =
    "Un resumen de tu progreso con tus propias marcas. No te compara con otros corredores: se fija en lo que has hecho y en lo que puedes seguir mejorando.";
  var RUN_LABEL = "Analizar mi evolución";

  var pending = null; // { runner, group, at }: tarjeta pulsada (nombre y grupo en bruto)
  var sessions = {}; // "runner||grupo" -> { text, meta } (solo en memoria de esta pestaña)
  var current = null; // ficha abierta: { key, runner, group, block, els, status, ... }
  var scheduled = false;

  /* ------------------------------------------------------------------ utilidades */

  function apiUrl(path) {
    var base = (typeof window.RMR_IA_URL === "string" && window.RMR_IA_URL) || DEFAULT_IA_URL;
    return String(base).replace(/\/+$/, "") + path;
  }

  function clean(text) {
    return String(text == null ? "" : text)
      .replace(/\s+/g, " ")
      .trim();
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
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

  // Texto de Gemini (párrafos, **negritas**, listas con guiones y títulos) -> HTML seguro.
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
        html += "<h4>" + inlineMarkdown(heading[1]) + "</h4>";
        return;
      }
      // Línea que es solo un título en negrita: **Tu evolución** o **Tu evolución:**
      if (/^\*\*[^*]+\*\*:?$/.test(line)) {
        html += "<h4>" + inlineMarkdown(line.replace(/:$/, "")) + "</h4>";
        return;
      }
      html += "<p>" + inlineMarkdown(line) + "</p>";
    });
    flushList();
    return html;
  }

  function metaLine(meta, cached) {
    var parts = [];
    var n = meta && Number(meta.pruebas);
    if (n > 0) parts.push(n === 1 ? "1 prueba" : n + " pruebas");
    if (meta && meta.subtitulo) parts.push(meta.subtitulo);
    parts.push(cached ? "resultado guardado en caché" : "generado ahora con Gemini");
    return parts.join(" · ");
  }

  /* ------------------------------------------------------------------ bloque */

  function createBlock() {
    var block = el("section", "ficha-ia");
    block.setAttribute("aria-label", "Análisis IA de tu evolución");

    var head = el("div", "ficha-ia-head");
    var heading = el("div", "ficha-ia-heading");
    heading.appendChild(el("p", "ficha-ia-eyebrow", "Análisis con IA · Solo para ti"));
    heading.appendChild(el("h3", "ficha-ia-title", "Tu evolución, trimestre a trimestre"));
    head.appendChild(heading);
    var tag = el("span", "ficha-ia-tag", "IA");
    tag.setAttribute("aria-hidden", "true");
    head.appendChild(tag);
    block.appendChild(head);

    block.appendChild(el("p", "ficha-ia-intro", INTRO));

    var runBtn = el("button", "ficha-ia-btn");
    runBtn.type = "button";
    var runLabel = el("span", "ficha-ia-btn-label", RUN_LABEL);
    runBtn.appendChild(runLabel);
    var actions = el("div", "ficha-ia-actions");
    actions.appendChild(runBtn);
    block.appendChild(actions);

    var loading = el("div", "ficha-ia-loading");
    loading.hidden = true;
    loading.appendChild(el("span", "ficha-ia-spinner")).setAttribute("aria-hidden", "true");
    loading.appendChild(el("span", "ficha-ia-loading-text", "Analizando tus marcas…"));
    block.appendChild(loading);

    var error = el("div", "ficha-ia-error");
    error.hidden = true;
    error.setAttribute("role", "alert");
    var errorText = el("span", "ficha-ia-error-text");
    error.appendChild(errorText);
    block.appendChild(error);

    var result = el("div", "ficha-ia-result");
    result.hidden = true;
    var resultHead = el("div", "ficha-ia-result-head");
    var resultMeta = el("p", "ficha-ia-result-meta");
    var copyBtn = el("button", "ficha-ia-copy", "Copiar");
    copyBtn.type = "button";
    resultHead.appendChild(resultMeta);
    resultHead.appendChild(copyBtn);
    result.appendChild(resultHead);
    var textEl = el("div", "ficha-ia-text");
    result.appendChild(textEl);
    block.appendChild(result);

    block._fichaEls = {
      runBtn: runBtn,
      runLabel: runLabel,
      loading: loading,
      error: error,
      errorText: errorText,
      result: result,
      resultMeta: resultMeta,
      copyBtn: copyBtn,
      textEl: textEl,
    };

    runBtn.addEventListener("click", function () {
      if (!current || current.block !== block) return;
      if (current.status === "loading") return;
      runAnalysis();
    });

    copyBtn.addEventListener("click", function () {
      if (!current || current.block !== block) return;
      copyText(copyBtn, current);
    });

    return block;
  }

  function applyStatus() {
    var ctx = current;
    if (!ctx) return;
    var e = ctx.els;
    var status = ctx.status;
    e.runBtn.disabled = status === "loading";
    e.runLabel.textContent =
      status === "loading"
        ? "Analizando tus marcas…"
        : status === "error"
          ? "Reintentar"
          : status === "done"
            ? "Volver a analizar"
            : RUN_LABEL;
    e.loading.hidden = status !== "loading";
    e.error.hidden = status !== "error";
    if (status === "error") {
      e.errorText.textContent = ctx.errorMessage || "No se pudo generar el análisis.";
    }
    var showResult = status === "done" && !!ctx.text;
    e.result.hidden = !showResult;
    if (showResult) {
      e.textEl.innerHTML = renderAiText(ctx.text);
      e.resultMeta.textContent = metaLine(ctx.meta, ctx.cached);
    }
  }

  function mountBlock(block, info) {
    var key = info.runner + "||" + info.group;
    var els = block._fichaEls;
    var saved = sessions[key];
    current = {
      key: key,
      runner: info.runner,
      group: info.group,
      block: block,
      els: els,
      status: "idle",
      text: "",
      meta: null,
      cached: false,
      errorMessage: "",
    };
    els.copyBtn.textContent = "Copiar";
    if (saved) {
      current.text = saved.text;
      current.meta = saved.meta;
      current.cached = true;
      current.status = "done";
    }
    applyStatus();
  }

  /* ------------------------------------------------------------------ análisis */

  async function runAnalysis() {
    var ctx = current;
    if (!ctx) return;
    if (ctx.status === "loading") return;
    ctx.status = "loading";
    ctx.errorMessage = "";
    applyStatus();

    var controller = new AbortController();
    var timer = setTimeout(function () {
      controller.abort();
    }, AI_TIMEOUT_MS);

    try {
      var res = await fetch(apiUrl("/api/corredor"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ runner: ctx.runner, group: ctx.group }),
        signal: controller.signal,
      });
      var data = null;
      try {
        data = await res.json();
      } catch (e) {
        data = null;
      }
      if (current !== ctx) return;
      if (!res.ok || !data || data.ok === false) {
        var message =
          data && typeof data.error === "string" && data.error
            ? data.error
            : "No se pudo generar el análisis (HTTP " + res.status + ").";
        throw new Error(message);
      }
      if (typeof data.text !== "string" || !data.text.trim()) {
        throw new Error("El servidor no devolvió texto. Inténtalo de nuevo.");
      }
      ctx.text = data.text;
      ctx.meta = data.meta || {};
      ctx.cached = !!data.cached;
      sessions[ctx.key] = { text: data.text, meta: ctx.meta };
      ctx.status = "done";
      applyStatus();
    } catch (err) {
      if (current !== ctx) return;
      var text;
      if (err && (err.name === "AbortError" || /tardando demasiado/.test(err.message || ""))) {
        text = "El análisis está tardando demasiado. Inténtalo de nuevo en unos segundos.";
      } else if (
        err &&
        err.message &&
        !/Failed to fetch|NetworkError|Load failed|network error/i.test(err.message)
      ) {
        text = err.message;
      } else {
        text = "No se pudo conectar con el servidor de análisis. Comprueba tu conexión e inténtalo de nuevo.";
      }
      ctx.errorMessage = text;
      ctx.status = "error";
      applyStatus();
    } finally {
      clearTimeout(timer);
    }
  }

  async function copyText(btn, ctx) {
    var text = ctx.text || "";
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
    btn.textContent = ok ? "¡Copiado!" : "No se pudo copiar";
    clearTimeout(btn._copyTimer);
    if (ok) {
      btn._copyTimer = setTimeout(function () {
        btn.textContent = "Copiar";
      }, 2000);
    }
  }

  /* ------------------------------------------------------------------ ficha (Radix) */

  function findRunnerDialog() {
    var dialogs = document.querySelectorAll('[role="dialog"]');
    for (var i = 0; i < dialogs.length; i++) {
      var d = dialogs[i];
      var h2 = d.querySelector("h2");
      if (!h2 || !h2.querySelector("span.truncate")) continue;
      if (!d.querySelector("div.overflow-y-auto")) continue;
      var ps = d.querySelectorAll("p");
      for (var j = 0; j < ps.length && j < 6; j++) {
        if (/ficha de corred/i.test(ps[j].textContent || "")) return d;
      }
    }
    return null;
  }

  function findBlock(content) {
    var children = content.children;
    for (var i = 0; i < children.length; i++) {
      if (children[i].classList && children[i].classList.contains("ficha-ia")) return children[i];
    }
    return null;
  }

  function resolveRunner(dialog) {
    var h2 = dialog.querySelector("h2");
    if (!h2) return null;
    var nameEl = h2.querySelector("span.truncate");
    var runner = clean(nameEl ? nameEl.textContent : "");
    if (!runner) return null;
    var groupTitle = "";
    var spans = h2.querySelectorAll("span");
    for (var i = 0; i < spans.length; i++) {
      if (spans[i] === nameEl) continue;
      var t = clean(spans[i].textContent);
      if (t) {
        groupTitle = t;
        break;
      }
    }
    var group = groupTitle;
    // Si la ficha se abrió desde una tarjeta, usamos su grupo en bruto (p. ej. «Grupo 2 LyX 20:30»).
    if (pending && pending.runner === runner && Date.now() - pending.at < 6000) {
      if (pending.group) group = pending.group;
      pending = null;
    }
    if (!group) return null;
    return { runner: runner, group: group };
  }

  function check() {
    scheduled = false;
    var dialog = findRunnerDialog();
    if (!dialog) {
      current = null;
      return;
    }
    var content = dialog.querySelector("div.overflow-y-auto");
    if (!content) return;
    var existing = findBlock(content);
    if (existing && current && current.block === existing) return;
    var info = resolveRunner(dialog);
    if (!info) return;

    var block = existing || createBlock();
    // Arriba del contenido de la ficha (debajo de la cabecera con el nombre y el grupo).
    if (block.parentNode !== content) content.insertBefore(block, content.firstChild);
    mountBlock(block, info);
  }

  function scheduleCheck() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(check, 40);
  }

  function init() {
    // Capturamos la tarjeta pulsada antes de que React abra la ficha.
    document.addEventListener(
      "click",
      function (event) {
        var target = event.target;
        var button = target && target.closest ? target.closest("button") : null;
        if (!button) return;
        if ((button.textContent || "").indexOf("Ver ficha") === -1) return;
        var nameEl = button.querySelector("div.truncate");
        var groupEl = button.querySelector("span.truncate");
        var runner = clean(nameEl ? nameEl.textContent : "");
        var group = clean(groupEl ? groupEl.textContent : "");
        if (runner && group) pending = { runner: runner, group: group, at: Date.now() };
      },
      true
    );

    if (typeof MutationObserver === "function") {
      var observer = new MutationObserver(scheduleCheck);
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
    scheduleCheck();
    window.addEventListener("load", scheduleCheck);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
