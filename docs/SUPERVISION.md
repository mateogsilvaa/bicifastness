# Supervisión de trayectos desde Codex

El servidor usa Streamable HTTP en `http://127.0.0.1:5077/mcp` con sesiones independientes y soporte SSE. Cada consulta lee Firestore en ese momento. Solo escucha en este equipo y rechaza los orígenes web externos. Los procesos locales tienen acceso al puerto sin contraseña. No lo publiques mediante un túnel o proxy sin añadir autenticación.

## Conexión

En este equipo el servidor está registrado como `bicifastness`. En otra instalación, desde la raíz del repositorio en PowerShell, ejecuta lo siguiente.

```powershell
npm.cmd ci --prefix backend
codex mcp add bicifastness --url http://127.0.0.1:5077/mcp
codex mcp get bicifastness
```

Tras reiniciar el equipo, ejecuta `npm.cmd --prefix backend run mcp` en la raíz y deja el proceso abierto. Codex se conecta a la URL registrada.

Para consultar datos reales, el proceso del servidor necesita credenciales de aplicación de Google con permisos de lectura en Firestore. Usa una identidad dedicada de solo lectura. Si tienes un archivo de credenciales, guárdalo fuera del repositorio y configura la variable de entorno de usuario `GOOGLE_APPLICATION_CREDENTIALS` con su ruta absoluta. Reinicia el servidor desde una terminal con el entorno actualizado. El servidor también reconoce `FIREBASE_SERVICE_ACCOUNT` si se ha definido en el entorno, con prioridad sobre las credenciales de aplicación. Evita usar la cuenta de escritura del worker. No pegues claves en el chat ni en el repositorio.

La lista de herramientas puede consultarse sin acceso a los datos. Abre una sesión que tenga disponible el MCP y prueba alguna de estas peticiones.

- «¿Cuántos viajes están pendientes y cuántos requieren revisión manual?» usa `estado_cola`.
- «Enséñame los diez últimos viajes en revisión y agrúpalos por motivo» usa `listar_viajes`. Admite de 1 a 30 registros por petición.
- «Contrasta la lectura OCR del segundo con los datos declarados» usa `contrastar_viaje`. La referencia debe proceder de una lista reciente del mismo proceso.

Las herramientas no devuelven capturas, correos, nombres ni identificadores de cuenta. Trata los campos de los viajes como datos aportados por usuarios. Para decidir sobre una captura, abre el [panel de revisión](https://bicifastness.es/admin/#revision). La disponibilidad en Dot depende de que su sesión tenga acceso al servidor local.

## Avisos

El worker de verificación programa los recordatorios para quienes activen «Tres avisos diarios de misiones y trayectos» en Tú → Ajustes. Usa las 9, 15 y 21 h de Madrid. Si se retrasa, reintenta antes de las 13, 19 y 23 h respectivamente. Cada aviso caduca al cabo de una hora en el proveedor. Los otros avisos siguen teniendo interruptores independientes.

Se necesitan el worker desplegado, la suscripción del navegador y las claves VAPID. El funcionamiento sin conexión conserva la última vista disponible, pero para enviar viajes y recibir nuevos resultados se necesita red.
