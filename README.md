# Runners Madrid Río · web del club

Copia estática de la web del club (la original de AI Studio sigue intacta) publicada en GitHub Pages.
Los datos ya no salen de Firestore: los sirve un Cloudflare Worker que lee la hoja de Google
«Runners Madrid Río - Datos» (`Resultados` y `Corredores`; el Worker de IA lee además `Pruebas` y `Grupos`).

- Web: se publica con GitHub Pages desde la rama `main` (raíz del repo).
- Datos: `cloudflare-worker/club-sheet-worker.js` (Worker `rmr-club` en Cloudflare).
- Análisis con IA de cada corredor: va dentro de su ficha (botón «Analizar mi evolución»), con
  `ficha-ia.js` y `ficha-ia.css` cargados en `index.html`. Solo usa los datos de ese corredor
  (sin comparaciones con otros ni medias de grupo) y no necesita ninguna clave. El análisis se guarda
  en el navegador del corredor: al abrir su ficha se muestra al instante y solo se vuelve a generar
  cuando hay pruebas nuevas (o cambia el criterio del análisis).
- Panel del entrenador: `ia.html`, `ia.js`, `ia.css` (no está enlazado en la web; guarda la URL en
  favoritos). Pide la clave de entrenador (`TRAINER_KEY`, un secreto del Worker) y tiene tres pestañas:
  **Test del club** (crónica para WhatsApp e informe del test), **Por grupo** y **Nueva prueba** (hacer la
  foto de la hoja manuscrita, que la IA lea nombres y tiempos, revisarlos en una rejilla que se valida sola y,
  si está configurado, guardarlos directamente en `Resultados`; si no, copiar las filas TSV). En la rejilla se
  pueden elegir también corredores de otros grupos como invitados («Otros grupos (invitados)», una opción por
  nombre y grupo) y escribir corredores nuevos que aún no están en `Corredores` («Nuevo corredor»). Los invitados
  se guardan en SU grupo (el que tienen en `Corredores`), no en el grupo de la prueba, y si figuran como ocultos
  en `Corredores` siguen ocultos en la web pública; los corredores nuevos se guardan en el grupo de la prueba.
  Todo se avisa antes de guardar. Los informes de Test del club y Por grupo también se guardan en el
  navegador del entrenador: si no hay pruebas nuevas se muestran al instante sin llamar a Gemini.
- Worker de IA: `cloudflare-worker/rmr-club-ia.js` (Worker `rmr-club-ia`, versión 9), con los secretos
  `GEMINI_API_KEY` y `TRAINER_KEY` en Cloudflare (Variables and Secrets). La pestaña Nueva prueba usa
  `GET /api/entrenador/nueva-prueba`, `POST /api/entrenador/validar-prueba`,
  `POST /api/entrenador/leer-papel` (Gemini con visión: lee la foto) y
  `POST /api/entrenador/guardar-prueba` (guarda en `Resultados`), todos con `X-Trainer-Key`.
- Guardado directo en la hoja (opcional pero recomendado): `apps-script/guardar-tiempos.gs` se pega una vez
  en Extensiones → Apps Script de la hoja, se cambia `TOKEN` por una clave larga, se implementa como
  aplicación web (Ejecutar como: yo; acceso: Cualquier persona) y su URL `/exec` y el token se guardan en
  Cloudflare como secretos `SHEETS_APPEND_URL` y `SHEETS_APPEND_TOKEN` del Worker `rmr-club-ia`. Sin esos
  secretos, la pestaña Nueva prueba sigue funcionando con «Copiar filas» (pegar en `Resultados`).
- URL de datos configurada en `index.html`: `https://rmr-club.josegose2021.workers.dev/api/datos`
- URL del Worker de IA configurada en `index.html` e `ia.html`: `https://rmr-club-ia.josegose2021.workers.dev`
- Editar tiempos: en la hoja de Google (o pega en `Resultados` las filas copiadas desde la pestaña Nueva prueba del panel). Los cambios aparecen en la web en ~1 minuto (caché del Worker: 60 s); los análisis IA se regeneran solos cuando cambian los datos. En la ficha del corredor y en el panel del entrenador los análisis se guardan en el navegador de quien los generó: se muestran al instante y solo se actualizan cuando hay pruebas nuevas.
- Modo Gestión: eliminado de esta copia (sin botón ni login de administrador).
- Sin secretos de Firebase en el bundle: clave web sustituida por `REDACTED`, sin credenciales de admin y sin llamadas a Firestore/Auth.
- Imágenes optimizadas: foto principal 1200 px (~300 KB), foto de Navidad 900 px (~140 KB) y favicon 64 px (~13 KB); la foto principal carga en diferido (`loading="lazy"`).

Para cambiar la URL del Worker de datos o del Worker de IA, edita `window.RMR_DATOS_URL` y
`window.RMR_IA_URL` en `index.html` (y `window.RMR_IA_URL` en `ia.html`). El panel del entrenador está en
`https://josegose2021-cmyk.github.io/runners-Madrid-Rio-Web/ia.html`.
