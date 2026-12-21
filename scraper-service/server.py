"""
Minimal HTTP wrapper around scrape.py.

  POST /scrape    body: {"query": "...", "location": "..."}
  POST /cache     body: {"query": "...", "location": "...", "events": [...]}
  GET  /health    returns {"ok": true}
"""

import hashlib
import os
import random
import sys
import time
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

# scrape.py exposes scrape(), cache_get(), cache_set() at module scope.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scrape as scraper

app = FastAPI()


class ScrapeRequest(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    location: str = Field(default="", max_length=200)


class CacheRequest(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    location: str = Field(default="", max_length=200)
    events: list[dict[str, Any]] = Field(min_length=1, max_length=20)


def _cache_key(query: str, location: str) -> str:
    return hashlib.md5(f"{query}:{location}".encode()).hexdigest()


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/cache")
def set_cache(req: CacheRequest):
    query = req.query.strip()
    location = req.location.strip()
    if not query:
        raise HTTPException(status_code=400, detail="query is required")
    scraper.cache_set(_cache_key(query, location), req.events)
    return {"ok": True}


@app.post("/scrape")
def do_scrape(req: ScrapeRequest):
    query = req.query.strip()
    location = req.location.strip()
    if not query:
        raise HTTPException(status_code=400, detail="query is required")

    cache_key = _cache_key(query, location)
    cached = scraper.cache_get(cache_key)
    if cached:
        return {"source": "cache", "events": cached}

    # Keep worst-case retry budget inside the API client's 60s request timeout.
    deadline = time.monotonic() + 45.0
    html, status = scraper.scrape(query, location)
    if status != "OK" and time.monotonic() + 10.0 < deadline:
        time.sleep(random.uniform(3.0, 6.0))
        html, status = scraper.scrape(query, location)

    if status != "OK":
        return {"source": "error", "status": status, "events": []}

    return {
        "source": "live",
        "status": "OK",
        "html": scraper.slim_html(html or ""),
    }
