FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 BIND=0.0.0.0 PORT=8300 MODULE_DB=/state/module.db
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && mkdir /state && chown 1000:1000 /state
COPY bloom_supply_chain_analysis/ ./bloom_supply_chain_analysis/
USER 1000:1000
EXPOSE 8300
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8300/healthz',timeout=3)"
CMD ["python","-m","bloom_supply_chain_analysis"]
