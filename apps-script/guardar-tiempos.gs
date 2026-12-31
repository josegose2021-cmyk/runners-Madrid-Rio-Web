/**
 * Guardar tiempos de una prueba en la hoja «Runners Madrid Río - Datos»
 * Puente entre el Worker «rmr-club-ia» y la pestaña «Resultados».
 *
 * CÓMO SE INSTALA (una sola vez, desde el ordenador):
 *   1. Abre la hoja «Runners Madrid Río - Datos» en Google Sheets.
 *   2. Menú Extensiones → Apps Script.
 *   3. Borra lo que haya y pega este archivo entero.
 *   4. Cambia TOKEN por una clave larga y aleatoria (mínimo 16 caracteres;
 *      mejor 30 o más, sin espacios). No la compartas ni la pegues en el chat.
 *      La misma clave se pone en Cloudflare como secreto SHEETS_APPEND_TOKEN.
 *   5. Pulsa «Implementar» → «Nueva implementación» → tipo «Aplicación web»:
 *        - Ejecutar como: Yo (tu cuenta)
 *        - Quién tiene acceso: Cualquier persona
 *      (es necesario para que el Worker pueda llamarla; la protección es el TOKEN).
 *   6. Copia la URL que acaba en /exec y pégala en Cloudflare como secreto
 *      SHEETS_APPEND_URL del Worker rmr-club-ia.
 *   7. Comprueba que el script funciona: abre esa URL /exec en el navegador;
 *      debe responder {"ok":true,"servicio":"rmr-guardar-tiempos","listo":true}.
 *
 * Si cambias TOKEN, vuelve a implementar («Nueva versión») y actualiza también
 * el secreto SHEETS_APPEND_TOKEN en Cloudflare.
 *
 * Qué hace: recibe {token, sheet:"Resultados", filas:[[8 columnas], ...]},
 * comprueba el token y la cabecera, y añade las filas que no existan todavía
 * (sin duplicar) al final de la pestaña Resultados. Responde siempre en JSON:
 * {ok:true, added, skipped, total} o {ok:false, error}.
 */

var TOKEN = "PON_AQUI_UNA_CLAVE_LARGA_Y_ALEATORIA";
var SHEET_NAME = "Resultados";
var COLUMNS = ["Temporada", "Trimestre", "Mes", "Grupo", "Nombre", "Prueba", "Parcial / Serie", "Tiempo"];
var TOKEN_MIN_LENGTH = 16;

function doGet() {
  return jsonOut_({ ok: true, servicio: "rmr-guardar-tiempos", listo: tokenReady_() });
}

function tokenReady_() {
  return typeof TOKEN === "string" && TOKEN.indexOf("PON_AQUI") !== 0 && TOKEN.length >= TOKEN_MIN_LENGTH;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function clean_(v) {
  return v === null || v === undefined ? "" : String(v).trim();
}

function keyPart_(v) {
  return clean_(v).replace(/\s+/g, " ").toLowerCase();
}

function splitKey_(v) {
  var t = clean_(v);
  var m = t.match(/^serie\s*(\d+)$/i);
  if (m) return "serie " + Number(m[1]);
  if (/^2[.,]5\s*k$/i.test(t)) return "2.5k";
  if (/^5\s*k$/i.test(t)) return "5k";
  return keyPart_(t);
}

function rowKey_(row) {
  var values = [];
  for (var i = 0; i < COLUMNS.length; i++) values.push(clean_(row[i]));
  return [
    values[0],
    values[1].replace(/^trimestre\s+/i, ""),
    keyPart_(values[2]),
    keyPart_(values[3]),
    keyPart_(values[4]),
    keyPart_(values[5]),
  ].join("|") + "|" + splitKey_(values[6]);
}

function doPost(e) {
  try {
    if (!tokenReady_()) {
      return jsonOut_({
        ok: false,
        error: "El TOKEN del Apps Script no está configurado. Cambia TOKEN por una clave larga y vuelve a implementar el Web App.",
      });
    }
    var body;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    } catch (parseErr) {
      return jsonOut_({ ok: false, error: "Cuerpo JSON inválido." });
    }
    if (!body || typeof body !== "object") {
      return jsonOut_({ ok: false, error: "Cuerpo JSON inválido." });
    }
    if (clean_(body.token) !== TOKEN) {
      return jsonOut_({ ok: false, error: "Token incorrecto." });
    }
    var sheetName = clean_(body.sheet) || SHEET_NAME;
    if (sheetName !== SHEET_NAME) {
      return jsonOut_({ ok: false, error: "Este script solo escribe en la pestaña " + SHEET_NAME + "." });
    }
    var filas = body.filas;
    if (!Array.isArray(filas) || !filas.length) {
      return jsonOut_({ ok: false, error: "No hay filas que guardar." });
    }
    if (filas.length > 600) {
      return jsonOut_({ ok: false, error: "Demasiadas filas de una vez (máximo 600)." });
    }
    for (var i = 0; i < filas.length; i++) {
      var row = filas[i];
      if (!Array.isArray(row) || row.length !== COLUMNS.length) {
        return jsonOut_({ ok: false, error: "La fila " + (i + 1) + " no tiene " + COLUMNS.length + " columnas." });
      }
      for (var c = 0; c < row.length; c++) {
        if (typeof row[c] !== "string" && typeof row[c] !== "number") {
          return jsonOut_({ ok: false, error: "La fila " + (i + 1) + " tiene un valor no válido." });
        }
        var text = clean_(row[c]);
        if (text.length > 80) {
          return jsonOut_({ ok: false, error: "La fila " + (i + 1) + " tiene un valor demasiado largo." });
        }
        row[c] = text;
      }
    }

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) {
      return jsonOut_({ ok: false, error: "La hoja está ocupada ahora mismo. Inténtalo de nuevo en unos segundos." });
    }
    try {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var sheet = ss.getSheetByName(SHEET_NAME);
      if (!sheet) {
        return jsonOut_({ ok: false, error: "No existe la pestaña " + SHEET_NAME + "." });
      }
      var header = sheet.getRange(1, 1, 1, COLUMNS.length).getValues()[0];
      for (var h = 0; h < COLUMNS.length; h++) {
        if (clean_(header[h]).toLowerCase() !== COLUMNS[h].toLowerCase()) {
          return jsonOut_({
            ok: false,
            error: "La cabecera de " + SHEET_NAME + " no coincide con las columnas esperadas (" + COLUMNS.join(", ") + ").",
          });
        }
      }
      var lastRow = sheet.getLastRow();
      var existing = {};
      if (lastRow > 1) {
        var values = sheet.getRange(2, 1, lastRow - 1, COLUMNS.length).getValues();
        for (var r = 0; r < values.length; r++) existing[rowKey_(values[r])] = true;
      }
      var toAppend = [];
      var skipped = 0;
      var seenNow = {};
      for (var f = 0; f < filas.length; f++) {
        var key = rowKey_(filas[f]);
        if (existing[key] || seenNow[key]) {
          skipped++;
          continue;
        }
        seenNow[key] = true;
        toAppend.push(filas[f]);
      }
      if (toAppend.length) {
        sheet.getRange(sheet.getLastRow() + 1, 1, toAppend.length, COLUMNS.length).setValues(toAppend);
      }
      return jsonOut_({ ok: true, added: toAppend.length, skipped: skipped, total: filas.length });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonOut_({ ok: false, error: String((err && err.message) || err) });
  }
}
