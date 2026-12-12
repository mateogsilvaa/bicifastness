// Solo las tablas públicas compartidas, nunca documentos personales ni capturas.
const publica = (nombre) => /^(mapa|ranking-(clanes|general|sprint|fondo|constancia))$/.test(nombre);
export function guardarTabla(nombre, datos) {
  if (!publica(nombre)) return;
  try {
    if (datos) localStorage.setItem('bf_tabla:' + nombre, JSON.stringify({ datos, fecha: Date.now() }));
    else localStorage.removeItem('bf_tabla:' + nombre);
  } catch { /* sin espacio */ }
}

export function ultimaTabla(nombre) {
  if (!publica(nombre)) return null;
  try {
    const copia = JSON.parse(localStorage.getItem('bf_tabla:' + nombre));
    if (copia && Date.now() - copia.fecha < 7 * 86400000) return copia.datos;
    if (copia) localStorage.removeItem('bf_tabla:' + nombre);
  } catch { /* sin almacenamiento */ }
  return null;
}
