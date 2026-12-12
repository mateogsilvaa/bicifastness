'use strict';

const { diaMadrid, inicioDelDiaMadrid } = require('./util');
const push = require('./push');

function franja(fecha) {
  const hora = Number(fecha.toLocaleString('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', hourCycle: 'h23' }));
  if (hora >= 9 && hora < 13) return 'mañana';
  if (hora >= 15 && hora < 19) return 'tarde';
  if (hora >= 21 && hora < 23) return 'noche';
  return null;
}

function mensaje(turno, subido) {
  if (turno === 'mañana') return {
    titulo: 'Tus misiones ya están listas', cuerpo: 'Descubre los retos de hoy y los puntos que puedes sumar.', url: '/',
  };
  if (turno === 'tarde') return subido
    ? { titulo: 'Ya has subido un trayecto', cuerpo: 'Consulta su estado en tu perfil.', url: '/yo/' }
    : { titulo: 'Todavía no has subido ningún trayecto hoy', cuerpo: 'Si ya has salido, añade tu captura de BiciMAD.', url: '/subir/' };
  return subido
    ? { titulo: 'Así termina tu día', cuerpo: 'Mira cómo vas en la clasificación de Madrid.', url: '/clasificacion/' }
    : { titulo: 'Últimas horas del día', cuerpo: '¿Te queda alguna captura por subir? Puedes añadirla desde Fotos.', url: '/subir/' };
}

// El worker puede repetirse o retrasarse. El documento privado por persona
// reserva la franja antes de contactar con el proveedor. No contiene endpoints.
async function enviarDiarios(db, simular, fecha = new Date()) {
  const turno = franja(fecha);
  if (!turno || !push.configurar()) return;
  const dia = diaMadrid(fecha);
  const clave = dia + '-' + turno;
  const control = db.doc('avisosDiarios/control/turnos/' + turno);
  if ((await control.get()).data()?.dia === dia) return;
  if (turno === 'mañana' && !(await db.doc('config/misiones/dias/' + dia).get()).exists) return;
  const usuarios = await db.collection('usuarios').where('push.avisos.resumenDiario', '==', true).get();
  const destinos = usuarios.docs.filter((d) => !d.data().suspendido && push.quiere(d.data(), 'resumenDiario'));
  const subidas = new Set();
  if (destinos.length && turno !== 'mañana') {
    const viajes = await db.collection('tiempos_viaje').where('creado', '>=', new Date(inicioDelDiaMadrid(fecha))).select('uid').get();
    for (const viaje of viajes.docs) subidas.add(viaje.data().uid);
  }
  let fallos = 0;
  for (const { id } of destinos) {
    const ref = db.doc('avisosDiarios/control/destinos/' + id);
    try {
      if (!simular) {
        const reservado = await db.runTransaction(async (tx) => {
          if ((await tx.get(ref)).data()?.clave === clave) return false;
          tx.set(ref, { clave });
          return true;
        });
        if (!reservado) continue;
      }
      const resultado = await push.enviar(id, 'resumenDiario', {
        ...mensaje(turno, subidas.has(id)), tag: clave,
      }, { simular });
      if (!simular && !resultado.enviados && !resultado.motivo && !resultado.caducadas) {
        await ref.delete();
        fallos++;
      }
    } catch (error) {
      fallos++;
      console.warn('Aviso diario pendiente:', error.message);
    }
  }
  if (!simular && !fallos) await control.set({ dia });
}

module.exports = { franja, mensaje, enviarDiarios };
