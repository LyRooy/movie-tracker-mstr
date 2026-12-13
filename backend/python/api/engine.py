import platform
import time
from datetime import datetime, timezone
from pathlib import Path

import requests
from fastapi import APIRouter, Depends

from api.recommendations import db, llm_recommender, model_manager, verify_api_key
from api.survey import LATENCY_CSV_PATH, SUBMISSIONS_DIR, get_latency_stats

router = APIRouter(prefix="/admin/engine", tags=["Engine Diagnostics"])

STARTED_AT = time.time()
STARTED_AT_ISO = datetime.now(timezone.utc).isoformat()


def _file_meta(path: Path) -> dict:
    if not path.exists():
        return {"exists": False, "size_mb": None, "updated_at": None}
    try:
        stat = path.stat()
        return {
            "exists": True,
            "size_mb": round(stat.st_size / (1024 * 1024), 2),
            "updated_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
        }
    except OSError:
        return {"exists": False, "size_mb": None, "updated_at": None}


def _normalize_model_name(name: str) -> str:
    clean = (name or "").strip().lower()
    if clean and ":" not in clean:
        return f"{clean}:latest"
    return clean


def _check_ollama() -> dict:
    url = f"{llm_recommender.v1_url}/models"
    t0 = time.perf_counter()
    try:
        res = requests.get(url, timeout=3.5)
        latency_ms = round((time.perf_counter() - t0) * 1000, 2)
        if res.status_code != 200:
            return {
                "online": False,
                "base_url": llm_recommender.v1_url,
                "chat_model": llm_recommender.chat_model,
                "embed_model": llm_recommender.embed_model,
                "latency_ms": latency_ms,
                "available_models": [],
                "chat_model_available": False,
                "embed_model_available": False,
                "error": f"HTTP {res.status_code}",
            }

        payload = res.json() if res.content else {}
        available = [
            str(item.get("id")).strip()
            for item in (payload.get("data") or [])
            if isinstance(item, dict) and item.get("id")
        ]
        normalized_available = {_normalize_model_name(m) for m in available}
        chat_ok = _normalize_model_name(llm_recommender.chat_model) in normalized_available
        embed_ok = _normalize_model_name(llm_recommender.embed_model) in normalized_available

        return {
            "online": True,
            "base_url": llm_recommender.v1_url,
            "chat_model": llm_recommender.chat_model,
            "embed_model": llm_recommender.embed_model,
            "latency_ms": latency_ms,
            "available_models": available,
            "chat_model_available": chat_ok,
            "embed_model_available": embed_ok,
            "error": None,
        }
    except Exception as exc:
        latency_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "online": False,
            "base_url": llm_recommender.v1_url,
            "chat_model": llm_recommender.chat_model,
            "embed_model": llm_recommender.embed_model,
            "latency_ms": latency_ms,
            "available_models": [],
            "chat_model_available": False,
            "embed_model_available": False,
            "error": str(exc),
        }


@router.get("/status", dependencies=[Depends(verify_api_key)])
def get_engine_status():
    """Zwraca rzeczywisty status serwera domowego FastAPI, Ollamy, modeli w RAM/na dysku oraz statystyki latencji."""
    local_db_path = Path(db.local_db_path)
    if not local_db_path.exists():
        local_db_path = Path(__file__).resolve().parent.parent / "movies.db"

    latency_stats = get_latency_stats()
    submissions_count = (
        len(list(SUBMISSIONS_DIR.glob("user_*.json")))
        if SUBMISSIONS_DIR.exists()
        else 0
    )

    return {
        "server": {
            "status": "online",
            "started_at": STARTED_AT_ISO,
            "uptime_seconds": round(max(0.0, time.time() - STARTED_AT), 1),
            "python_version": platform.python_version(),
            "checked_at": datetime.now(timezone.utc).isoformat(),
        },
        "ollama": _check_ollama(),
        "models": {
            "cf": {
                "loaded": model_manager.cf_model is not None,
                "data_signature": (
                    model_manager.cf_data_signature[:12]
                    if model_manager.cf_data_signature
                    else None
                ),
                "file": _file_meta(model_manager.cf_model_path),
            },
            "cb": {
                "loaded": model_manager.tfidf_matrix is not None,
                "shape": (
                    list(model_manager.tfidf_matrix.shape)
                    if model_manager.tfidf_matrix is not None
                    else None
                ),
                "file": _file_meta(model_manager.cb_model_path),
            },
            "vector_index": {
                "loaded": llm_recommender.embeddings is not None,
                "movies_count": int(llm_recommender.active_count or 0),
                "dim": int(llm_recommender.dim or 0),
                "embed_model": llm_recommender.embed_model,
                "file": _file_meta(llm_recommender.models_dir / "movie_embeddings.npy"),
            },
            "local_db": {
                "file": _file_meta(local_db_path),
            },
        },
        "latency": {
            **latency_stats,
            "file": _file_meta(LATENCY_CSV_PATH),
        },
        "survey_backup": {
            "submissions_count": submissions_count,
        },
    }


@router.post("/reload", dependencies=[Depends(verify_api_key)])
def reload_engine_models():
    """Przeładowuje modele CF, CB oraz indeks wektorowy z dysku do pamięci RAM."""
    cf_ok = model_manager.load_cf_model()
    cb_ok = model_manager.load_cb_model()
    vec_ok = llm_recommender.load_index()
    return {
        "status": "reloaded",
        "reloaded": {
            "cf": cf_ok,
            "cb": cb_ok,
            "vector_index": vec_ok,
        },
        "engine": get_engine_status(),
    }
