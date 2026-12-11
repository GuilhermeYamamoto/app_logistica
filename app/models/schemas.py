"""Schemas Pydantic para validação de dados."""

from typing import Optional
from pydantic import BaseModel, EmailStr, Field


class LoginRequest(BaseModel):
    """Dados de login."""

    username: str
    password: str


class ModuleInfo(BaseModel):
    """Informações de um módulo Odoo."""

    name: str
    model: str
    description: str
    route: Optional[str] = None


class ApiResponse(BaseModel):
    """Resposta padrão da API."""

    success: bool
    message: str
    data: Optional[dict] = None

class QualityAlert(BaseModel):
    """Modelo de Alerta de Qualidade."""

    picking_id: int
    causas_qa_id: list[int] = []
    reprovacao: str
    # Float: a quantidade recebida pode ser fracionada (ex.: KG).
    quantidade_nao_conforme: float
    descricao_geral: str
    especificado_quality: str
    encontrado_quality: str
    photos: list[str] = Field(default_factory=list)

class MissingMaterialHelpdesk(BaseModel):
    """Dados do ticket de falta de material."""

    picking_id: int
    qtd_demanda_fms: float
    qtd_separada_fms: float
    qtd_falta_fms: float
    disposicao_falta_fms: str


class ReceivedQuantity(BaseModel):
    """Modelo para atualizar a quantidade recebida."""

    picking_id: int
    move_line_id: int | None = None
    received_quantity: float

class SavePickingPhotos(BaseModel):
    """Modelo para registrar as fotos de um picking."""

    picking_id: int
    # Fotos novas (Base64) tiradas nesta sessão.
    photos: list[str] = Field(default_factory=list)
    # Ao alterar fotos já registradas: ids (stock.picking.picture) das
    # fotos antigas que devem ser mantidas. As demais são excluídas.
    # None = primeiro registro (nenhuma foto antiga é excluída).
    keep_photo_ids: list[int] | None = None
    # Ao alterar fotos já registradas: ids (quality.check) dos pontos de
    # controle cujas fotos devem ser mantidas. Nos demais exibidos no
    # modal, o campo "picture" é limpo.
    keep_check_ids: list[int] | None = None


class BarcodeScan(BaseModel):
    """Código de barras lido para um recebimento."""

    barcode: str


class ChatMessageRequest(BaseModel):
    """Mensagem enviada no chat privado da equipe de T.I."""

    texto: str = Field(..., min_length=1, max_length=500)
