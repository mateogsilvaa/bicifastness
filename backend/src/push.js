'use strict';

/**
 * Avisos push web (#33).
 *
 * POR QUE PUSH Y NO CORREO. El aviso mas util del juego es "te quedan cuatro
 * horas de racha". Por correo llega tarde y molesta; por push llega a tiempo y
 * se ignora sin abrir nada.
 *
 * LO QUE HAY QUE ASUMIR
 *
 *   - En iOS NO hay push si la web no esta anadida a la pantalla de inicio. Por
 *     eso este issue depende de la PWA (#52): sin instalarla, medio mundo se
 *     queda fuera y no hay forma de arreglarlo desde aqui.
 *   - Hacen falta claves VAPID, y el envio va desde el worker. Nunca desde el
 *     navegador: la clave privada firma los envios y en el cliente seria
 *     publica.
 *   - Una suscripcion caduca sola. El navegador la revoca al desinstalar la
 *     app, al limpiar los datos del sitio o porque si. Un 404 o un 410 del
 *     servicio de push significan "esta ya no vale": hay que borrarla, no
 *     reintentarla eternamente.
 *
 * NADA SE ENVIA A QUIEN NO LO HAYA ACEPTADO. No es una promesa: sin suscripcion
 * guardada no hay a donde enviar, y `quiere()` filtra ademas por el tipo.
 */

const webpush = require('web-push');
const { db } = require('./db');
const { diaMadrid } = require('./util');

/**
 * Tipos de aviso. La lista es cerrada a proposito: sin ella se acaba enviando
 * de todo, y el push es el canal que mas rapido se desactiva para siempre.
 */
const TIPOS = {
  resumenDiario: {
    etiqueta: 'Tres avisos diarios de misiones y trayectos',
    porDefecto: false,
  },
  viajeResuelto: {
    etiqueta: 'Cuando se resuelve un trayecto',
    // Lo que la persona esta esperando activamente: por defecto, si.
    porDefecto: true,
  },
  rachaEnPeligro: {
    etiqueta: 'Cuando mi racha está en peligro',
    porDefecto: true,
  },
  // El que mas hace volver: alguien concreto te ha quitado algo concreto. Por
  // defecto SI, como la racha: es informacion sobre algo tuyo, no publicidad.
  recordPerdido: {
    etiqueta: 'Cuando alguien me quita un récord',
    porDefecto: true,
  },
  // Lo mismo un escalon mas abajo: no te quitan el record, pero alguien te
  // pasa por delante en un tramo tuyo. Uno por aprobacion como mucho: solo a
  // quien se queda justo detras del tiempo nuevo.
  adelantado: {
    etiqueta: 'Cuando alguien me adelanta en un tramo',
    porDefecto: true,
  },
  // Un canje de enlace de evento tarda unos minutos (lo resuelve el worker):
  // este aviso es como se entera quien ya cerro la pagina.
  recompensa: {
    etiqueta: 'Cuando consigo un banner o un lema',
    porDefecto: true,
  },
  // El cierre de la liga, cada dos semanas: subes, bajas o sigues. Es de lo
  // poco que pasa sin que entres, asi que por defecto si.
  cambioDivision: {
    etiqueta: 'Cuando se cierra la liga',
    porDefecto: true,
  },
  // Solo la administracion (la web no lo enseña a nadie mas): un viaje acaba
  // de ir a la cola de revision y lo tiene que mirar una persona.
  revisionPendiente: {
    etiqueta: 'Cuando hay un trayecto para revisar',
    porDefecto: true,
    soloAdmin: true,
  },
};

let configurado = false;

/**
 * Prepara las claves. Devuelve false si no hay, y entonces no se envia nada.
 *
 * Sin claves NO es un error: es el estado normal hasta que alguien las genere
 * (`node scripts/claves-push.js`). Que el worker reviente por eso seria peor
 * que quedarse sin avisos.
 */
function configurar() {
  if (configurado) return true;

  const publica = process.env.VAPID_PUBLIC_KEY;
  const privada = process.env.VAPID_PRIVATE_KEY;
  const contacto = process.env.VAPID_SUBJECT || 'mailto:avisos@bicifastness.es';

  if (!publica || !privada) return false;

  webpush.setVapidDetails(contacto, publica, privada);
  configurado = true;
  return true;
}

/**
 * ¿Quiere esta persona este tipo de aviso?
 *
 * `undefined` significa "no lo ha tocado", no "lo ha desactivado": se aplica el
 * valor por defecto del tipo. Confundir las dos cosas es como se acaba sin
 * enviar nada a nadie, o enviando de todo a todos.
 */
function quiere(usuario, tipo) {
  const suscripciones = usuario?.push?.suscripciones;
  if (!Array.isArray(suscripciones) || !suscripciones.length) return false;

  const preferencia = usuario.push?.avisos?.[tipo];
  if (preferencia === undefined) return TIPOS[tipo]?.porDefecto === true;
  return preferencia === true;
}

/**
 * Envia un aviso a todas las suscripciones de una persona.
 *
 * Una misma cuenta puede tener varias: el movil y el ordenador son dos
 * navegadores distintos y cada uno tiene la suya. Enviar solo a la ultima
 * dejaria sin aviso al dispositivo que se este usando.
 *
 * NUNCA lanza. Un fallo de push no puede tumbar la verificacion de viajes.
 */
/**
 * Solo los servicios de push de los navegadores. La suscripcion la escribe el
 * propio navegador en su perfil, asi que sin esto bastaba con poner como
 * `endpoint` cualquier URL para que el worker le hiciera peticiones desde
 * GitHub Actions (y con las cabeceras VAPID del proyecto).
 */
const SERVICIOS_PUSH = [
  /(^|\.)fcm\.googleapis\.com$/, /(^|\.)android\.googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/,
  /(^|\.)push\.apple\.com$/,
];

function endpointValido(suscripcion) {
  try {
    const url = new URL(suscripcion?.endpoint);
    return url.protocol === 'https:' && SERVICIOS_PUSH.some((r) => r.test(url.hostname))
      && typeof suscripcion?.keys?.p256dh === 'string' && typeof suscripcion?.keys?.auth === 'string';
  } catch {
    return false;
  }
}

async function enviar(uid, tipo, mensaje, { simular = false } = {}) {
  if (!configurar()) return { enviados: 0, motivo: 'sin claves VAPID' };

  const ref = db().doc(`usuarios/${uid}`);
  const snap = await ref.get();
  if (!snap.exists) return { enviados: 0, motivo: 'no existe' };

  const usuario = snap.data();
  if (!quiere(usuario, tipo)) return { enviados: 0, motivo: 'no lo quiere' };

  const todas = usuario.push.suscripciones;
  // Las que no son de un servicio de push de verdad se tiran como caducadas.
  const suscripciones = todas.filter(endpointValido);
  const falsas = todas.filter((s) => !endpointValido(s));
  if (simular) return { enviados: suscripciones.length, simulado: true };

  const carga = JSON.stringify({ ...mensaje, tipo });
  const caducadas = [...falsas];
  let enviados = 0;

  for (const suscripcion of suscripciones) {
    try {
      await webpush.sendNotification(suscripcion, carga, tipo === "resumenDiario" ? { TTL: 3600 } : {});
      enviados++;
    } catch (error) {
      // 404 y 410 son la respuesta del servicio de push a "esta suscripcion ya
      // no existe". Reintentarla es tirar tiempo en cada pasada, para siempre.
      if (error.statusCode === 404 || error.statusCode === 410) {
        caducadas.push(suscripcion);
      } else {
        console.warn(`  push a ${uid}: ${error.statusCode || error.message}`);
      }
    }
  }

  if (caducadas.length) await olvidar(uid, caducadas);

  return { enviados, caducadas: caducadas.length };
}

/** Quita del usuario las suscripciones que el servicio ya no reconoce. */
async function olvidar(uid, suscripciones) {
  const ref = db().doc(`usuarios/${uid}`);
  const snap = await ref.get();
  if (!snap.exists) return;

  const muertas = new Set(suscripciones.map((s) => s.endpoint));
  const vivas = (snap.data().push?.suscripciones || []).filter((s) => !muertas.has(s.endpoint));

  await ref.update({ 'push.suscripciones': vivas });
}

/**
 * A quien avisar de que su racha esta en peligro.
 *
 * Es el aviso que justifica todo esto, y el que mas facil es enviar mal: a
 * quien ya ha salido hoy, a quien no tiene racha que perder, o dos veces el
 * mismo dia. Las tres cosas convierten el push en algo que se desactiva.
 */
function rachaEnPeligro(usuarios, hoy) {
  return usuarios.filter((u) => {
    if (!quiere(u, 'rachaEnPeligro')) return false;
    // Sin racha no hay nada que perder, y el aviso no significaria nada.
    if (!(u.racha > 0)) return false;
    // Ya ha salido hoy: la racha esta salvada.
    //
    // `ultimoDiaActivo` es la medianoche del dia en Madrid EN MILISEGUNDOS
    // (`rachas.diaDe`), y `hoy` es un 'YYYY-MM-DD'. Compararlos directamente
    // daba SIEMPRE distinto, asi que este corte no cortaba nada: el aviso de
    // "tu racha esta en peligro" salia cada tarde tambien a quien ya habia
    // salido, que es la forma mas rapida de que alguien apague los avisos.
    if (u.ultimoDiaActivo && diaMadrid(new Date(u.ultimoDiaActivo)) === hoy) return false;
    // Y una sola vez al dia.
    if (u.push?.ultimoAvisoRacha === hoy) return false;
    return true;
  });
}

module.exports = { TIPOS, configurar, quiere, enviar, olvidar, rachaEnPeligro, endpointValido };
