"""Router do Acompanhamento de Pedidos."""

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates

from app.config import settings, static_asset_version
from app.core.auth import OdooClient
from app.core.security import get_odoo_client
from app.services.acompanhamento_pedidos_service import AcompanhamentoPedidosService

router = APIRouter(tags=["acompanhamento-pedidos"])
templates = Jinja2Templates(directory=settings.TEMPLATES_DIR)
templates.env.globals["static_asset_version"] = static_asset_version


def numero_br(value: float, decimals: int = 2) -> str:
    """Formata um número no padrão brasileiro (1.234,56)."""
    text = f"{float(value or 0):,.{decimals}f}"
    return text.replace(",", "_").replace(".", ",").replace("_", ".")


templates.env.filters["numero_br"] = numero_br


@router.get("/acompanhamento-pedidos", response_class=HTMLResponse)
async def acompanhamento_pedidos_page(request: Request, client: OdooClient = Depends(get_odoo_client)):
    """Retorna a página com os pedidos de venda que estão no inventário."""
    orders = AcompanhamentoPedidosService.list_orders(client)
    return templates.TemplateResponse(
        request=request,
        name="acompanhamento_pedidos/acompanhamento_pedidos.html",
        context={"orders": orders},
    )
