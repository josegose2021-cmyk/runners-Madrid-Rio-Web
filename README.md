# Runners Madrid Río · web del club

Copia estática de la web del club (la original de AI Studio sigue intacta) publicada en GitHub Pages.
Los datos ya no salen de Firestore: los sirve un Cloudflare Worker que lee la hoja de Google
«Runners Madrid Río - Datos» (`Resultados` y `Corredores`).

- Web: se publica con GitHub Pages desde la rama `main` (raíz del repo).
- Datos: `cloudflare-worker/club-sheet-worker.js` (Worker `rmr-club` en Cloudflare).
- Análisis con IA: `ia.html`, `ia.js`, `ia.css` + Worker `cloudflare-worker/rmr-club-ia.js` (Worker `rmr-club-ia`, con la clave de Gemini como secreto `GEMINI_API_KEY`). La página está enlazada desde la cabecera («Análisis IA») y pide el mismo código de acceso del club.
- URL de datos configurada en `index.html`: `https://rmr-club.josegose2021.workers.dev/api/datos`
- Editar tiempos: en la hoja de Google. Los cambios aparecen en la web en ~1 minuto (caché del Worker: 60 s); los análisis IA se regeneran solos cuando cambian los datos.
- Modo Gestión: eliminado de esta copia (sin botón ni login de administrador).
- Sin secretos de Firebase en el bundle: clave web sustituida por `REDACTED`, sin credenciales de admin y sin llamadas a Firestore/Auth.
- Imágenes optimizadas: foto principal 1200 px (~300 KB), foto de Navidad 900 px (~140 KB) y favicon 64 px (~13 KB); la foto principal carga en diferido (`loading="lazy"`).

Para cambiar la URL del Worker de datos, edita `window.RMR_DATOS_URL = ...` en `index.html`. Para cambiar la URL del Worker de IA, edita `window.RMR_IA_URL = ...` en `ia.html`. La URL de la página de análisis (que ya pide el código de acceso) es `https://josegose2021-cmyk.github.io/runners-Madrid-Rio-Web/ia.html`.
