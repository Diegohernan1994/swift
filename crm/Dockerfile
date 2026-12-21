FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ENV=production \
    ALLOW_SETUP=0 \
    HOST=0.0.0.0 \
    PORT=8090 \
    CRM_DB_PATH=/data/swift_crm.sqlite3

WORKDIR /app

RUN groupadd -g 10001 swiftcrm && \
    useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin swiftcrm && \
    mkdir -p /data && chown -R swiftcrm:swiftcrm /data /app

COPY --chown=swiftcrm:swiftcrm security.py db.py copilot.py server.py ./
COPY --chown=swiftcrm:swiftcrm public ./public

USER 10001
VOLUME ["/data"]
EXPOSE 8090

CMD ["python", "server.py"]
