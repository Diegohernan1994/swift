# Swift Mini-CRM

Agency-grade, multi-tenant Mini-CRM for **Swift Ad Solutions** with signed HMAC-SHA256 anti-replay webhooks, first-party Web Analytics, CSV/JSON export, and an internal CRM-only AI Support & Hybrid Voice Copilot.

## Stack
- Python 3.12 (stdlib only — zero external pip dependencies)
- SQLite (WAL mode, persistent `/data` volume in Docker)
- Vanilla HTML/CSS/JS with Swift Ad Solutions brand system (`#7436bb`, `League Spartan`)

## Local Development
```powershell
$env:ENV="development"
$env:ALLOW_SETUP="1"
$env:OPENAI_API_KEY="sk-..." # optional (falls back to local mode + browser voice if omitted)
python server.py
```
Open `http://127.0.0.1:8090` to create your initial admin account.

## Run Mandatory OWASP Security & CRM Tests
```powershell
python -m unittest discover -s tests -v
```

## Production Deploy (Docker on VPS)

1. Generate your PBKDF2-HMAC-SHA256 (600,000 iterations) admin password hash:
```bash
python3 -c "from security import hash_password; print(hash_password('YourStrong12+CharPassword'))"
```

2. Build and run with persistent `/data` volume (`ENV=production` enforces fail-closed startup):
```bash
docker build -t swift-crm .

docker run -d \
  --name swift-crm \
  --restart unless-stopped \
  -p 127.0.0.1:8090:8090 \
  -v swift_crm_data:/data \
  -e ENV=production \
  -e ALLOW_SETUP=0 \
  -e PUBLIC_PANEL_URL=https://crm-swift.gdtwo.com \
  -e ALLOWED_ORIGINS=https://crm-swift.gdtwo.com \
  -e TRUSTED_PROXIES=127.0.0.1 \
  -e ADMIN_USER=admin \
  -e ADMIN_PASSWORD_HASH='pbkdf2_sha256$600000$...' \
  -e OPENAI_API_KEY='sk-...' \
  -e OPENAI_MODEL=gpt-4o-mini \
  swift-crm
```

3. Connect **Swift Astro (`swift.gdtwo.com`)** to the CRM:
   - Log in to `https://crm-swift.gdtwo.com`, open **Webhooks & Setup**, and copy the 4 Cloudflare Pages environment variables:
     - `LEAD_WEBHOOK_URL`
     - `LEAD_WEBHOOK_SECRET`
     - `ANALYTICS_WEBHOOK_URL`
     - `ANALYTICS_WEBHOOK_SECRET`
   - Paste them in Cloudflare Pages → **Settings → Variables and Secrets** and redeploy.
