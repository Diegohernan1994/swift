# Swift Consulting & Marketing

Página principal en Astro, basada en la copia guardada de [Swift Ad Solutions](https://swiftadsolutions.com/). Los textos se mantienen en inglés. Los originales de WordPress quedan fuera del proyecto y todos los recursos visuales se sirven localmente.

## Ejecutar

Se probó con Node.js 24.12.0 y npm 11.6.2. Desde esta carpeta, en una instalación nueva, ejecutá

```sh
npm ci
npm run dev
```

Abrí la dirección local que imprime Astro. Por defecto usa el puerto 4321. Para probar la versión compilada ejecutá

```sh
npm run build
npm start
```

## Edición

- `src/pages/index.astro` organiza la página y sus metadatos.
- `src/components/` contiene la cabecera, portada, servicios, socios, Yelp, contacto y pie de página. Cada componente incluye sus estilos.
- `src/services.ts` reúne los textos de servicios.
- `src/styles/global.css` define tipografía, colores, márgenes y la escala de pantallas grandes.
- `public/media/` y `public/fonts/` contienen las fotos, los SVG extraídos de la copia, el video original, su versión móvil y League Spartan.

En pantallas mayores a 1920 px las medidas en rem aumentan proporcionalmente hasta 3840 px. Al reducir el ancho se reorganizan las columnas y las estadísticas. La información de redes sociales usa el mismo texto en móvil y escritorio. El sitio respeta la preferencia de movimiento reducido para el video, las transiciones y el carrusel.

## Formulario

La página se genera como HTML estático y `src/pages/api/contact.ts` se ejecuta en Node con el adaptador de Astro. El formulario valida los campos y agrega una línea JSON por consulta a `.swift-inbox/contacts.jsonl`. Esa carpeta está excluida de Git. Los datos quedan en disco, sin envío de correo ni integración con WordPress o un CRM.

Para un servidor configurá `SWIFT_INBOX` con una ruta privada y persistente fuera del directorio público y mantené en ejecución el servidor Node. Subir solo `dist/client` deja el formulario sin su ruta de servidor. Si cambia el dominio, revisá `site` y `security.allowedDomains` en `astro.config.mjs`.

La copia original no incluye destinos para los iconos de redes ni para los textos legales del pie. Se muestran sin enlaces. El correo que aparece en la versión de tablet se reproduce tal como figura en la copia.

## Comprobaciones

```sh
npm run check
npm test
```

Las pruebas compilan el proyecto, inician un servidor temporal y usan Chrome instalado en el equipo. Para probar con Microsoft Edge, en PowerShell ejecutá `$env:BROWSER_CHANNEL = 'msedge'` antes de `npm test`. Se comprueban 36 tamaños de pantalla, navegación, controles, reproducción y guardado de una consulta de prueba en una carpeta temporal independiente.

