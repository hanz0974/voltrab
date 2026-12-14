"""
Skema Pydantic untuk validasi request dan response.
"""
from pydantic import BaseModel
from typing import Optional


class DetectionResultItem(BaseModel):
    label: str
    confidence: float
    bbox: dict
    matched_component_id: Optional[str] = None
    # Model yang menemukan objek ini (deteksi multi-model)
    model_id: Optional[str] = None
    model_name: Optional[str] = None


class DetectionModelInfo(BaseModel):
    id: str
    name: str
    is_system: bool


class DetectionResponse(BaseModel):
    detections: list[DetectionResultItem]
    image_url: Optional[str] = None
    models_used: list[DetectionModelInfo] = []
    warnings: list[str] = []


class ModelValidationResponse(BaseModel):
    id: str
    status: str
    status_message: Optional[str] = None
    class_names: Optional[list[str]] = None
    input_size: Optional[int] = None
