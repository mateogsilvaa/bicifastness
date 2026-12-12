'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { servidor, crearApp } = require('../supervision');
const { franja, mensaje, enviarDiarios } = require('../src/avisos-diarios');
const push = require('../src/push');

test('MCP de lectura, referencias temporales y campos privados excluidos', async () => {
  const viaje = { exists: true, id: 'uid_privado_1', data: () => ({ uid: 'privado', estado: 'revision', ruta: '100-101' }) };
  const db = {
    collection() { return this; }, where() { return this; }, limit() { return this; }, orderBy() { return this; },
    count() { return this; }, get: async () => ({ docs: [viaje], data: () => ({ count: 1 }) }),
    doc: (path) => path,
    getAll: async () => [viaje, { data: () => ({ lectura: { confianza: 94, texto: 'privado' } }) }],
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await servidor(() => db).connect(a);
  await client.connect(b);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 3);
    assert.ok(tools.every((t) => t.annotations.readOnlyHint));
    async function ejecutar(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      assert.doesNotMatch(r.content[0].text, /privado/);
      return JSON.parse(r.content[0].text);
    }
    assert.equal((await ejecutar('estado_cola')).revision, 1);
    const [fila] = await ejecutar('listar_viajes');
    const ficha = await ejecutar('contrastar_viaje', { referencia: fila.referencia });
    assert.equal(ficha.lectura.confianza, 94);
    assert.ok((await client.callTool({ name: 'listar_viajes', arguments: { limite: 900 } })).isError);
  } finally { await client.close(); }
});

test('franjas de Madrid en invierno y verano, y texto según subidas', () => {
  assert.equal(franja(new Date('2026-07-01T07:01Z')), 'mañana');
  assert.equal(franja(new Date('2026-12-01T14:01Z')), 'tarde');
  assert.equal(franja(new Date('2026-12-01T20:01Z')), 'noche');
  assert.equal(franja(new Date('2026-12-01T23:01Z')), null);
  assert.equal(mensaje('tarde', false).url, '/subir/');
  assert.equal(mensaje('tarde', true).url, '/yo/');
});

test('tres avisos por día sin repetir en otra pasada ni avisar sin consentimiento', async (t) => {
  const datos = new Map();
  const enviados = [];
  t.mock.method(push, 'configurar', () => true);
  t.mock.method(push, 'enviar', async (id, tipo, aviso) => {
    enviados.push([id, aviso.tag]);
    return { enviados: 1 };
  });
  const db = {
    doc: (k) => ({
      get: async () => ({ exists: true, data: () => datos.get(k) }),
      set: async (v) => datos.set(k, v),
    }),
    runTransaction: (fn) => fn({ get: (r) => r.get(), set: (r, v) => r.set(v) }),
    collection: (nombre) => ({
      where() { return this; }, select() { return this; },
      get: async () => ({ docs: nombre === 'usuarios' ? [true, false].map((resumenDiario) => ({
        id: String(resumenDiario), data: () => ({ push: { avisos: { resumenDiario }, suscripciones: [{}] } }),
      })) : [] }),
    }),
  };
  for (const hora of ['08', '08', '14', '14', '20', '20']) {
    await enviarDiarios(db, false, new Date('2026-12-01T' + hora + ':15Z'));
  }
  assert.equal(enviados.length, 3);
  assert.ok(enviados.every(([id]) => id === 'true'));
});

test('Streamable HTTP abre una sesión, consulta en directo y rechaza orígenes externos', async () => {
  let total = 2;
  const db = {
    collection() { return this; }, where() { return this; }, count() { return this; },
    get: async () => ({ data: () => ({ count: total }) }),
  };
  const http = crearApp(() => db).listen(0, '127.0.0.1');
  await require('node:events').once(http, 'listening');
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  const transporte = new StreamableHTTPClientTransport(url);
  const cliente = new Client({ name: 'prueba-http', version: '1' });
  try {
    assert.equal((await fetch(url, { headers: { Origin: 'https://otro.example' } })).status, 403);
    await cliente.connect(transporte);
    assert.ok(transporte.sessionId);
    for (total of [2, 4]) {
      const r = await cliente.callTool({ name: 'estado_cola', arguments: {} });
      assert.equal(JSON.parse(r.content[0].text).pendiente, total);
    }
    await transporte.terminateSession();
  } finally {
    await cliente.close();
    http.close();
    http.closeAllConnections();
  }
});
