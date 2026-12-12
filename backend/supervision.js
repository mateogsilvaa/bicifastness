'use strict';

// Las credenciales y los documentos
// completos nunca forman parte de una respuesta del servidor.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { createMcpExpressApp } = require('@modelcontextprotocol/sdk/server/express.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { isInitializeRequest } = require('@modelcontextprotocol/sdk/types.js');
const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const { createHash } = require('node:crypto');
const admin = require('firebase-admin');

function conectar() {
  if (!admin.apps.length) {
    const cuenta = process.env.FIREBASE_SERVICE_ACCOUNT && JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (cuenta && cuenta.project_id !== 'bicifastness') throw new Error('Proyecto incorrecto');
    admin.initializeApp({
      projectId: 'bicifastness',
      credential: cuenta ? admin.credential.cert(cuenta) : admin.credential.applicationDefault(),
    });
  }
  return admin.firestore();
}

function resumen(doc) {
  const d = doc.data();
  return {
    referencia: createHash('sha256').update(doc.id).digest('hex').slice(0, 20),
    ruta: d.ruta, fecha: d.fechaViaje, segundos: d.tiempoSegundos,
    estado: d.estado, motivos: d.motivos || [], recibido: d.creado?.toDate?.().toISOString(),
  };
}

function servidor(base = conectar) {
  const mcp = new McpServer({ name: 'bicifastness', version: '1.0.0' });
  const referencias = new Map();
  function consulta(nombre, description, inputSchema, ejecutar) {
    mcp.registerTool(nombre, {
      description, inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
      try {
        const datos = await ejecutar(base(), args);
        return { content: [{ type: 'text', text: JSON.stringify(datos) }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'No se pudo consultar Firestore. Comprueba las credenciales locales y el permiso de lectura en bicifastness.' }] };
      }
    });
  }
  consulta('estado_cola', 'Cuenta los trayectos pendientes y los que requieren revisión manual.', {}, async (db) => {
    const filas = await Promise.all(['pendiente', 'revision'].map(async (estado) => {
      const snap = await db.collection('tiempos_viaje').where('estado', '==', estado).count().get();
      return [estado, snap.data().count];
    }));
    return Object.fromEntries(filas);
  });
  consulta('listar_viajes', 'Lista viajes por estado, con motivos y referencia temporal para contrastar el OCR.', {
    estado: z.enum(['revision', 'pendiente', 'rechazado', 'aprobado']).default('revision'),
    limite: z.number().int().min(1).max(30).default(10),
  }, async (db, { estado, limite }) => {
    const snap = await db.collection('tiempos_viaje').where('estado', '==', estado)
      .orderBy('creado', 'desc').limit(limite).get();
    return snap.docs.map((doc) => {
      const viaje = resumen(doc);
      referencias.set(viaje.referencia, doc.id);
      if (referencias.size > 200) referencias.delete(referencias.keys().next().value);
      return viaje;
    });
  });
  consulta('contrastar_viaje', 'Compara el trayecto declarado con su lectura automática. No devuelve imágenes ni datos de cuenta.', {
    referencia: z.string().regex(/^[a-f0-9]{20}$/),
  }, async (db, { referencia }) => {
    const id = referencias.get(referencia);
    if (!id) return { aviso: 'Vuelve a listar los viajes para obtener una referencia actual.' };
    const [viaje, auditoria] = await db.getAll(db.doc('tiempos_viaje/' + id), db.doc('auditorias/' + id));
    if (!viaje.exists) return { aviso: 'El trayecto ya no está disponible.' };
    const l = (auditoria.data() || viaje.data().auditoria)?.lectura;
    return { declarado: resumen(viaje), lectura: l ? {
      origen: l.origen, destino: l.destino, segundos: l.segundosDuracion, confianza: l.confianza,
    } : null };
  });
  return mcp;
}

// Cada cliente conserva su propia conexión SSE y sus referencias de viajes.
function crearApp(base) {
  const app = createMcpExpressApp({ host: '127.0.0.1', allowedHosts: ['127.0.0.1'] });
  const sesiones = new Map();
  app.all('/mcp', async (req, res) => {
    // Solo clientes locales. Una página abierta en otro origen no puede consultar la cola.
    if (req.headers.origin && req.headers.origin !== 'http://127.0.0.1:' + req.socket.localPort) {
      return res.sendStatus(403);
    }
    if (!['POST', 'GET', 'DELETE'].includes(req.method)) return res.sendStatus(405);
    const id = req.headers['mcp-session-id'];
    let sesion = sesiones.get(id);
    if (!sesion) {
      if (id) return res.sendStatus(404);
      if (req.method !== 'POST' || !isInitializeRequest(req.body)) return res.sendStatus(400);
      if (sesiones.size >= 64) return res.sendStatus(503);
      const transporte = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (clave) => sesiones.set(clave, sesion),
      });
      sesion = { transporte, mcp: servidor(base) };
      transporte.onclose = () => {
        clearTimeout(sesion.reloj);
        sesiones.delete(transporte.sessionId);
      };
      await sesion.mcp.connect(transporte);
    }
    clearTimeout(sesion.reloj);
    sesion.reloj = setTimeout(() => sesion.mcp.close(), 60 * 60 * 1000).unref();
    await sesion.transporte.handleRequest(req, res, req.body);
  });
  return app;
}

if (require.main === module) {
  crearApp().listen(5077, '127.0.0.1', () => {
    console.log('BiciFastness MCP en http://127.0.0.1:5077/mcp');
  });
}
module.exports = { servidor, crearApp };
