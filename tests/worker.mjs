import { onRequest as crm } from '../functions/api/crm/[[route]].js';
import { onRequestPost as chat } from '../functions/api/ai-chat.js';
import { onRequestPost as track } from '../functions/api/track.js';
import { onRequestPost as contact } from '../functions/api/contact.js';
import { onRequestPost as audit } from '../functions/api/ai-audit.js';

const routes = new Map([
  ['/api/ai-chat', chat], ['/api/ai-audit', audit], ['/api/track', track], ['/api/contact', contact],
]);

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/crm/')) {
      return crm({ request, env, params: { route: pathname.slice(9).split('/') } });
    }
    const post = routes.get(pathname);
    if (post && request.method === 'POST') return post({ request, env });
    return env.STATIC.fetch(request);
  },
};
