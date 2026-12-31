# Bloom Supply Chain Analysis

Bloom · Phase 1 · Module 16 · API v1

Treats entity as supplier and customer as recipient. Returns direct suppliers, direct customers and distinct second-tier suppliers. Self-relationships are rejected. Send both ends of the graph for complete coverage. Use the unfiltered view for incoming edges.

## Import from another project

Run `python -m pip install .` in this checkout. The library requires Python 3.11+ and Pydantic. It imports no other Bloom repository.

```python
import json
from importlib.resources import files
from bloom_supply_chain_analysis import run, Record

rows = json.loads(
    files("bloom_supply_chain_analysis")
    .joinpath("sample.json")
    .read_text(encoding="utf-8")
)
print(run(rows))
print(Record.model_json_schema())
```

Use `run(records)` with 1–5,000 dictionaries. It validates, normalizes timestamps, removes exact duplicates, orders by publication time and computes the summary. For updates to the same entity and UID, send one version per batch. No server or database is required for the Python call.

## Standalone service

In a fresh environment run `python -m pip install -r requirements.txt`, then `python -m unittest discover -s tests -v`. Start the service from this directory.

```sh
export SERVICE_KEY="$(python -c 'import secrets;print(secrets.token_urlsafe(40))')"
export DEMO=1
export MODULE_DB=data/demo.db
python -m bloom_supply_chain_analysis
```

PowerShell equivalent

```powershell
$env:SERVICE_KEY = python -c "import secrets;print(secrets.token_urlsafe(40))"
$env:DEMO = "1"
$env:MODULE_DB = "data/demo.db"
python -m bloom_supply_chain_analysis
```

The server binds to `127.0.0.1:8316`. Set `PORT` to change it. Check `GET /healthz` for module identity. In a private application, configure a durable random service key, set `DEMO=0`, and use a separate database for real data. Keep the service on a private network.

| Endpoint | Operation |
| --- | --- |
| GET /v1/schema | Record JSON schema |
| POST /v1/ingest | Atomically validate and save a JSON array |
| GET /v1/view | Return records and summary with optional entity, limit and offset |

Send `Authorization: Bearer <SERVICE_KEY>` for all data endpoints. The maximum page size is 5,000. Aggregates cover the returned page. The REST wrapper in `runtime.py` ships with this package so you can deploy it independently. Domain changes normally belong in `domain.py`.

## One fictional record

```json
{
  "uid": "demo-16-1",
  "entity": "IN-0005",
  "at": "2026-12-18T15:30:00+05:30",
  "source": "Example supplier statement",
  "customer": "IN-0002",
  "product": "Solar substrates"
}
```

All input timestamps must include a UTC offset. A source URL is optional. Use the same stable company IDs as the central directory. Economic series use country codes. Keep real records and credentials out of commits.

## Delivery

Pull requests and pushes to main run tests and build a wheel and Docker image. A version tag such as `v0.1.0` also triggers image publication to GitHub Container Registry when the repository has the required permissions. Docker listens on internal port 8300. Mount persistent writable storage at `/state`. See the infrastructure repository for gateway configuration.
