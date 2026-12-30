# Runners Madrid Río · web del club

Copia estática de la web del club (la original de AI Studio sigue intacta) publicada en GitHub Pages.
Los datos ya no salen de Firestore: los sirve un Cloudflare Worker que lee la hoja de Google
«Runners Madrid Río - Datos» (`Resultados` y `Corredores`).

- Web: se publica con GitHub Pages desde la rama `main` (raíz del repo).
- Datos: `cloudflare-worker/club-sheet-worker.js` (Worker `rmr-club` en Cloudflare).
- Análisis con IA de cada corredor: va dentro de su ficha (botón «Analizar mi evolución»), con
  `ficha-ia.js` y `ficha-ia.css` cargados en `index.html`. Solo usa los datos de ese corredor
  (sin comparaciones con otros ni medias de grupo) y no necesita ninguna clave.
- Panel del entrenador: `ia.html`, `ia.js`, `ia.css` (no está enlazado en la web; guarda la URL en
  favoritos). Pide la clave de entrenador (`TRAINER_KEY`, un secreto del Worker) y sirve para generar
  la crónica para WhatsApp, el informe del test y el informe por grupo.
- Worker de IA: `cloudflare-worker/rmr-club-ia.js` (Worker `rmr-club-ia`), con los secretos
  `GEMINI_API_KEY` y `TRAINER_KEY` en Cloudflare (Variables and Secrets).
- URL de datos configurada en `index.html`: `https://rmr-club.josegose2021.workers.dev/api/datos`
- URL del Worker de IA configurada en `index.html` e `ia.html`: `https://rmr-club-ia.josegose2021.workers.dev`
- Editar tiempos: en la hoja de Google. Los cambios aparecen en la web en ~1 minuto (caché del Worker: 60 s); los análisis IA se regeneran solos cuando cambian los datos.
- Modo Gestión: eliminado de esta copia (sin botón ni login de administrador).
- Sin secretos de Firebase en el bundle: clave web sustituida por `REDACTED`, sin credenciales de admin y sin llamadas a Firestore/Auth.
- Imágenes optimizadas: foto principal 1200 px (~300 KB), foto de Navidad 900 px (~140 KB) y favicon 64 px (~13 KB); la foto principal carga en diferido (`loading="lazy"`).

Para cambiar la URL del Worker de datos o del Worker de IA, edita `window.RMR_DATOS_URL` y
`window.RMR_IA_URL` en `index.html` (y `window.RMR_IA_URL` en `ia.html`). El panel del entrenador está en
`https://josegose2021-cmyk.github.io/runners-Madrid-Rio-Web/ia.html`.
