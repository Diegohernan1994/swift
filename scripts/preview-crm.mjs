import { launchSite } from '../tests/site.mjs';

// This loopback-only preview has no production bindings and no outbound network.
const site = await launchSite();
console.log('Web local  ' + site.origin + '/');
console.log('CRM local  ' + site.origin + '/crm/');
console.log('Usá datos ficticios. La base temporal se descarta al detener el servidor con Ctrl+C.');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await site.stop();
    process.exit(0);
  });
}
