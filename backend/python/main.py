import os
import sys
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from api.recommendations import router as recommendations_router
from api.survey import router as survey_router
from api.engine import router as engine_router

# Pobranie klucza z pamięci RAM kontenera
MVT_API_KEY = os.getenv("MVT_API_KEY")

if not MVT_API_KEY:
    print("BŁĄD KRYTYCZNY: Zmienna środowiskowa MVT_API_KEY nie została ustawiona!")
    sys.exit(1)

app = FastAPI(title="MVT Recommendation API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Endpointy rekomendacji (cf/cb/llm/hybrid/ask-ai).
app.include_router(recommendations_router)

# Endpointy kopii zapasowej ankiet i pomiaru opoznien.
app.include_router(survey_router)

# Endpointy diagnostyki silnika AI na serwerze domowym.
app.include_router(engine_router)

@app.get("/health")
async def health_check():
    return {"status": "healthy"}
