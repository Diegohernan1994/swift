# Swift Consulting & Marketing

Página principal en Astro, basada en la copia guardada de [Swift Ad Solutions](https://swiftadsolutions.com/). Los textos se mantienen en inglés. Los originales de WordPress quedan fuera del proyecto y todos los recursos visuales se sirven localmente.

## Ejecutar

Se probó con Node.js 24.12.0 y npm 11.6.2. Desde esta carpeta, en una instalación nueva, ejecutá

```sh
npm ci
npm run dev
```

Para editar la interfaz, abrí la dirección que imprime Astro. Por defecto usa el puerto 4321. Para probar el sitio completo con la API, el CRM y la mascota, ejecutá desde la carpeta `swift-astro`

```sh
npm run preview:crm
```

El comando compila el sitio e inicia Miniflare en un puerto libre de 127.0.0.1. La consola muestra las direcciones de la portada y de `/crm/`. La primera vez que abras el panel, creá un usuario de prueba. Solo usá datos ficticios. La base D1 queda en memoria, se descarta al cerrar el proceso y no comparte usuarios ni contactos con producción. El emulador bloquea las conexiones externas y usa respuestas de demostración para las consultas de IA.

## Edición

- `src/pages/index.astro` organiza la página y sus metadatos.
- `src/components/` contiene la cabecera, portada, servicios, socios, Yelp, contacto y pie de página. Cada componente incluye sus estilos.
- `src/services.ts` reúne los textos de servicios.
- `src/styles/global.css` define tipografía, colores, márgenes y la escala de pantallas grandes.
- `public/media/` y `public/fonts/` contienen las fotos, los SVG extraídos de la copia, el video original, su versión móvil y League Spartan.

En pantallas mayores a 1920 px las medidas en rem aumentan proporcionalmente hasta 3840 px. Al reducir el ancho se reorganizan las columnas y las estadísticas. La información de redes sociales usa el mismo texto en móvil y escritorio. El sitio respeta la preferencia de movimiento reducido para el video, las transiciones y el carrusel.

## CRM, formularios y Swifty

Astro genera la portada en `dist/` y copia el panel de `public/crm/`. Las rutas de `functions/api/` se ejecutan como Cloudflare Pages Functions. El panel necesita la base D1 enlazada como `DB` con las tablas de `crm-d1-schema.sql`. El alta inicial requiere `ALLOW_SETUP=1` y una base sin cuentas. Desactivá esa opción después del alta.

Los formularios confirman la entrega cuando D1 guarda la consulta o el webhook configurado la acepta. El CRM distingue formularios, conversaciones con Swifty y auditorías. Los contactos históricos de la mascota se incluyen en el filtro actual sin migrar los registros. Las exportaciones toman los mismos filtros que la tabla y recorren los resultados por lotes.

El botón de Swifty permite importar texto UTF-8 de un archivo TXT o MD al campo editable. El límite es de 800 caracteres en total. El envío ocurre al confirmar el mensaje. Las consultas individuales del copiloto se resuelven en el CRM, por ejemplo escribiendo «Buscar» seguido del nombre o correo. La integración externa de IA es opcional y usa las variables del entorno de Pages.

La copia original no incluye destinos para los iconos de redes ni para los textos legales del pie. Se muestran sin enlaces. El correo que aparece en la versión de tablet se reproduce tal como figura en la copia.

## Comprobaciones

```sh
npm run check
npm test
```

Las pruebas compilan el proyecto, inician un servidor temporal y usan Chrome instalado en el equipo. Para probar con Microsoft Edge, en PowerShell ejecutá `$env:BROWSER_CHANNEL = 'msedge'` antes de `npm test`. Se comprueban 36 tamaños de pantalla para la portada y nueve para el CRM y Swifty. La suite también valida la navegación, los formularios, el seguimiento de visitas, el copiloto y las exportaciones con 1.001 contactos ficticios en D1. Las pruebas no usan credenciales reales.

