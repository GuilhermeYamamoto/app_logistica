"""Acompanhamento de Pedidos.

Lista os pedidos de venda (sale.order) que ainda estão em andamento no
inventário, ou seja, que possuem algum picking em aberto nas etapas
atendidas pelo aplicativo.
"""

import logging
import xmlrpc.client
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List

from fastapi import HTTPException, status

from app.core.auth import OdooClient
from app.services.inventory_service import InventoryService

logger = logging.getLogger(__name__)

BRAZIL_TZ = timezone(timedelta(hours=-3))


class AcompanhamentoPedidosService:
    """Consulta dos pedidos de venda acompanhados no inventário."""

    # Situações em que o picking ainda não foi concluído nem cancelado.
    OPEN_PICKING_STATES = ["waiting", "confirmed", "assigned"]

    SALE_ORDER_FIELDS = [
        "name",
        "date_order",
        "data_entrega",
        "partner_id",
        "l10n_br_peso_total",
    ]

    @staticmethod
    def _fault_message(error: xmlrpc.client.Fault) -> str:
        """Extrai a última linha (a mensagem) do traceback devolvido pelo Odoo."""
        lines = [line.strip() for line in str(error.faultString or "").splitlines() if line.strip()]
        return lines[-1] if lines else "erro desconhecido"

    @staticmethod
    def _inventory_picking_type_ids() -> List[int]:
        """
        Tipos de operação (stock.picking.type) das etapas do inventário.
        Algumas etapas usam ids que não existem no Odoo (1200, 1390) e o
        beneficiamento lê outro modelo; esses ids são descartados pela busca.
        """
        return sorted({stage["picking_type_id"] for stage in InventoryService.get_inventory_stages()})

    @staticmethod
    def _delivery_status(value: Any) -> str:
        """
        Situação da entrega em relação a hoje (horário de Brasília):
        - "atrasado": entrega hoje ou em dias anteriores;
        - "amanha": entrega no dia seguinte;
        - "no-prazo": entrega a partir de depois de amanhã;
        - "sem-data": pedido sem data de entrega.
        """
        if not value:
            return "sem-data"
        delivery = date.fromisoformat(str(value)[:10])
        today = datetime.now(BRAZIL_TZ).date()
        if delivery <= today:
            return "atrasado"
        if delivery == today + timedelta(days=1):
            return "amanha"
        return "no-prazo"

    @staticmethod
    def _format_date(value: Any) -> str:
        """Converte 'AAAA-MM-DD' em 'DD/MM/AAAA'."""
        if not value:
            return ""
        return date.fromisoformat(str(value)[:10]).strftime("%d/%m/%Y")

    @staticmethod
    def _format_datetime(value: Any) -> str:
        """Converte o datetime do Odoo (UTC) para a data local 'DD/MM/AAAA'."""
        if not value:
            return ""
        moment = datetime.strptime(str(value), "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
        return moment.astimezone(BRAZIL_TZ).strftime("%d/%m/%Y")

    @staticmethod
    def _sale_order_ids_in_inventory(client: OdooClient) -> List[int]:
        """Ids dos pedidos de venda com picking em aberto no inventário."""
        pickings = client.execute(
            "stock.picking",
            "search_read",
            [
                ("pedido_venda_id", "!=", False),
                ("state", "in", AcompanhamentoPedidosService.OPEN_PICKING_STATES),
                ("picking_type_id", "in", AcompanhamentoPedidosService._inventory_picking_type_ids()),
            ],
            fields=["pedido_venda_id"],
        )
        return sorted({picking["pedido_venda_id"][0] for picking in pickings if picking.get("pedido_venda_id")})

    @staticmethod
    def _quantities_by_order(client: OdooClient, order_ids: List[int]) -> Dict[int, float]:
        """
        Soma o product_uom_qty das linhas (sale.order.line) de cada pedido.
        Linhas de seção e nota (display_type) são ignoradas.
        """
        groups = client.execute(
            "sale.order.line",
            "read_group",
            [("order_id", "in", order_ids), ("display_type", "=", False)],
            ["product_uom_qty:sum"],
            ["order_id"],
            lazy=False,
        )
        return {group["order_id"][0]: group.get("product_uom_qty") or 0.0 for group in groups if group.get("order_id")}

    @staticmethod
    def list_orders(client: OdooClient) -> List[Dict[str, Any]]:
        """Retorna os pedidos de venda que estão no inventário, ordenados pela data de entrega."""
        try:
            order_ids = AcompanhamentoPedidosService._sale_order_ids_in_inventory(client)
            if not order_ids:
                return []

            orders = client.execute(
                "sale.order",
                "search_read",
                [("id", "in", order_ids)],
                fields=AcompanhamentoPedidosService.SALE_ORDER_FIELDS,
                order="data_entrega asc, name asc",
            )
            quantities = AcompanhamentoPedidosService._quantities_by_order(client, order_ids)
        except xmlrpc.client.Fault as error:
            logger.error("Erro do Odoo no acompanhamento de pedidos: %s", error.faultString)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Não foi possível consultar os pedidos de venda no Odoo: {AcompanhamentoPedidosService._fault_message(error)}",
            ) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar os pedidos de venda no Odoo.",
            ) from error

        fmt = AcompanhamentoPedidosService
        return [
            {
                "id": order["id"],
                "name": order.get("name") or "",
                "date_order": fmt._format_datetime(order.get("date_order")),
                "data_entrega": fmt._format_date(order.get("data_entrega")),
                "delivery_status": fmt._delivery_status(order.get("data_entrega")),
                "partner": order["partner_id"][1] if order.get("partner_id") else "",
                "peso": order.get("l10n_br_peso_total") or 0.0,
                "quantidade": quantities.get(order["id"], 0.0),
            }
            for order in orders
        ]
