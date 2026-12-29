# Runners Madrid Río · web del club

Copia estática de la web del club (la original de AI Studio sigue intacta) publicada en GitHub Pages.
Los datos ya no salen de Firestore: los sirve un Cloudflare Worker que lee la hoja de Google
«Runners Madrid Río - Datos» (`Resultados` y `Corredores`).

- Web: se publica con GitHub Pages desde la rama `main` (raíz del repo).
- Datos: `cloudflare-worker/club-sheet-worker.js` (Worker `rmr-club` en Cloudflare).
- URL de datos configurada en `index.html`: `https://rmr-club.josegose2021.workers.dev/api/datos`
- Editar tiempos: en la hoja de Google. Los cambios aparecen en la web en ~1 minuto (caché del Worker: 60 s).

Para cambiar la URL del Worker, edita la línea `window.RMR_DATOS_URL = ...` en `index.html`.
