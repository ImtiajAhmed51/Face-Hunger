"""Model runtime and embedding-store status."""

from __future__ import annotations

from fastapi import APIRouter

from ..deps import engine, models

router = APIRouter()


@router.get("/api/models")
def model_status():
    """Installed ONNX models, the execution provider each one loaded on, and the face engine."""
    return {**models.status(), "face_engine": engine.status()}
