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


@router.get("/api/acompanhamento-pedidos/{order_id}/itens")
def acompanhamento_pedidos_itens(order_id: int, client: OdooClient = Depends(get_odoo_client)):
    """Retorna os itens (sale.order.line) do pedido de venda selecionado."""
    return AcompanhamentoPedidosService.list_order_items(client, order_id)


@router.get("/api/acompanhamento-pedidos/{order_id}/ordem-compra/{product_id}")
def acompanhamento_pedidos_ordem_compra(order_id: int, product_id: int, client: OdooClient = Depends(get_odoo_client)):
    """Retorna os pedidos de compra ligados a um item (produto) do pedido de venda."""
    return AcompanhamentoPedidosService.get_item_purchase_orders(client, order_id, product_id)
