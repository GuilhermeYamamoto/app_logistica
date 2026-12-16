"""Acompanhamento de Pedidos.

Lista os pedidos de venda (sale.order) que ainda estão em andamento no
inventário, ou seja, que possuem algum picking em aberto nas etapas
atendidas pelo aplicativo, e os itens (sale.order.line) de cada pedido.
"""

import logging
import xmlrpc.client
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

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
        "carrier_id",
        "l10n_br_peso_total",
    ]

    SALE_ORDER_LINE_FIELDS = [
        "order_id",
        "product_id",
        "product_uom_qty",
        "qty_invoiced",
        "product_uom",
        "l10n_br_pedido_compra",
        "codigo_item_cliente",
        "emite_certificado",
    ]

    # Tag do picking de separação (120) que indica a etapa de Conferência Separação.
    CONFERENCIA_SEPARACAO_TAG_ID = 32

    ####################################
    #  AUXILIARES
    ####################################

    @staticmethod
    def _fault_message(error: xmlrpc.client.Fault) -> str:
        """Extrai a última linha (a mensagem) do traceback devolvido pelo Odoo."""
        lines = [line.strip() for line in str(error.faultString or "").splitlines() if line.strip()]
        return lines[-1] if lines else "erro desconhecido"

    @staticmethod
    def _odoo_error(error: Exception, subject: str) -> HTTPException:
        """Converte uma falha na consulta ao Odoo em erro 502 com a mensagem do Odoo."""
        if isinstance(error, xmlrpc.client.Fault):
            logger.error("Erro do Odoo ao consultar %s: %s", subject, error.faultString)
            detail = f"Não foi possível consultar {subject} no Odoo: {AcompanhamentoPedidosService._fault_message(error)}"
        else:
            detail = f"Não foi possível consultar {subject} no Odoo."
        return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=detail)

    @staticmethod
    def _inventory_picking_type_ids() -> List[int]:
        """
        Tipos de operação (stock.picking.type) das etapas do inventário.
        Algumas etapas usam ids que não existem no Odoo (1200, 1390) e o
        beneficiamento lê outro modelo; esses ids são descartados pela busca.
        """
        return sorted({stage["picking_type_id"] for stage in InventoryService.get_inventory_stages()})

    # Prioridade da situação do picking na escolha da etapa (menor vence).
    STAGE_STATE_PRIORITY = {"assigned": 0, "confirmed": 1, "waiting": 2}

    @staticmethod
    def _stage_of(picking: Dict[str, Any]) -> Tuple[int, str]:
        """
        Posição no fluxo e nome da etapa do inventário em que o picking aparece.
        A posição segue a ordem das etapas do InventoryService; tipos fora do
        aplicativo vão para o fim. Separação (120) e Conferência Expedição (139)
        se dividem em duas etapas, seguindo as mesmas regras do InventoryService.
        """
        picking_type = picking.get("picking_type_id") or [0, ""]
        picking_type_id = picking_type[0]

        if picking_type_id == 120 and AcompanhamentoPedidosService.CONFERENCIA_SEPARACAO_TAG_ID in (picking.get("tag_ids") or []):
            picking_type_id = 1200
        elif picking_type_id == 139 and not picking.get("x_studio_local_definido"):
            picking_type_id = 1390

        stages = InventoryService.get_inventory_stages()
        for position, stage in enumerate(stages):
            if stage["picking_type_id"] == picking_type_id:
                return position, stage["name"]
        return len(stages), picking_type[1]

    @staticmethod
    def _current_stage(candidates: List[Tuple[int, int, str, bool]]) -> Tuple[str, bool]:
        """
        Escolhe a única etapa em que o item está agora.

        Cada picking em aberto do produto é um candidato (posição no fluxo,
        prioridade da situação, nome, aguardando). Os pickings de um pedido formam
        uma cadeia: as etapas seguintes ficam "waiting" até a anterior terminar.
        Por isso o item está na etapa mais cedo do fluxo; em empate, vence o picking
        pronto (assigned). O item fica marcado como "aguardando" quando o picking
        escolhido ainda não está pronto.
        """
        if not candidates:
            return "", False
        _, _, name, waiting = min(candidates)
        return name, waiting

    @staticmethod
    def _local_date(value: Any) -> Optional[date]:
        """Data local (Brasília) de um date ('AAAA-MM-DD') ou datetime UTC do Odoo."""
        if not value:
            return None
        text = str(value)
        if len(text) <= 10:
            return date.fromisoformat(text)
        moment = datetime.strptime(text, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
        return moment.astimezone(BRAZIL_TZ).date()

    @staticmethod
    def _delivery_status(value: Any) -> str:
        """
        Situação da entrega em relação a hoje (horário de Brasília):
        - "atrasado": entrega hoje ou em dias anteriores;
        - "amanha": entrega no dia seguinte;
        - "no-prazo": entrega a partir de depois de amanhã;
        - "sem-data": sem data de entrega.
        """
        delivery = AcompanhamentoPedidosService._local_date(value)
        if delivery is None:
            return "sem-data"
        today = datetime.now(BRAZIL_TZ).date()
        if delivery <= today:
            return "atrasado"
        if delivery == today + timedelta(days=1):
            return "amanha"
        return "no-prazo"

    @staticmethod
    def _format_date(value: Any) -> str:
        """Converte um date ou datetime do Odoo para a data local 'DD/MM/AAAA'."""
        local_date = AcompanhamentoPedidosService._local_date(value)
        return local_date.strftime("%d/%m/%Y") if local_date else ""

    @staticmethod
    def _join(values: List[str]) -> str:
        """Junta valores distintos, mantendo a ordem em que aparecem."""
        return ", ".join(dict.fromkeys(value for value in values if value))

    ####################################
    #  PRIMEIRA TELA: PEDIDOS DE VENDA
    ####################################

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
    def _line_count_by_order(client: OdooClient, order_ids: List[int]) -> Dict[int, int]:
        """
        Conta as linhas (sale.order.line) de cada pedido, ou seja, a quantidade de itens.
        Linhas de seção e nota (display_type) são ignoradas.
        """
        groups = client.execute(
            "sale.order.line",
            "read_group",
            [("order_id", "in", order_ids), ("display_type", "=", False)],
            ["order_id"],
            ["order_id"],
            lazy=False,
        )
        return {group["order_id"][0]: group.get("__count") or 0 for group in groups if group.get("order_id")}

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
            line_counts = AcompanhamentoPedidosService._line_count_by_order(client, order_ids)
        except (OSError, xmlrpc.client.Error) as error:
            raise AcompanhamentoPedidosService._odoo_error(error, "os pedidos de venda") from error

        fmt = AcompanhamentoPedidosService
        return [
            {
                "id": order["id"],
                "name": order.get("name") or "",
                "date_order": fmt._format_date(order.get("date_order")),
                "data_entrega": fmt._format_date(order.get("data_entrega")),
                "delivery_status": fmt._delivery_status(order.get("data_entrega")),
                "partner": order["partner_id"][1] if order.get("partner_id") else "",
                # Transportadora: carrier_id do pedido (delivery.carrier).
                "carrier": order["carrier_id"][1] if order.get("carrier_id") else "",
                "peso": order.get("l10n_br_peso_total") or 0.0,
                "quantidade_itens": line_counts.get(order["id"], 0),
            }
            for order in orders
        ]

    ####################################
    #  SEGUNDA TELA: ITENS DO PEDIDO
    ####################################
    #
    #  Os itens vêm do sale.order.line. As informações de inventário
    #  (etapa, fornecedor e lote) vêm dos pickings ligados ao pedido
    #  pelo campo pedido_venda_id, relacionados ao item pelo produto.
    #
    ####################################

    @staticmethod
    def _empty_product_info() -> Dict[str, List[Any]]:
        return {"stage_candidates": [], "suppliers": [], "lots": [], "purchases": []}

    @staticmethod
    def _picking_info_by_product(client: OdooClient, order_id: int) -> Dict[int, Dict[str, List[Any]]]:
        """
        Para cada produto do pedido, reúne:
        - stage_candidates: etapas dos pickings em aberto do produto (ver _current_stage);
        - suppliers: fornecedores dos pedidos de compra (pedido_compra_id) dos pickings;
        - lots: lotes das movimentações (stock.move.line) do produto;
        - purchases: ids dos pedidos de compra (pedido_compra_id) dos pickings.
        """
        pickings = client.execute(
            "stock.picking",
            "search_read",
            [("pedido_venda_id", "=", order_id), ("state", "!=", "cancel")],
            fields=["picking_type_id", "state", "tag_ids", "x_studio_local_definido", "pedido_compra_id"],
            order="id asc",
        )
        info: Dict[int, Dict[str, List[Any]]] = defaultdict(AcompanhamentoPedidosService._empty_product_info)
        if not pickings:
            return info

        pickings_by_id = {picking["id"]: picking for picking in pickings}
        picking_ids = list(pickings_by_id)

        # Fornecedor de cada pedido de compra ligado aos pickings.
        purchase_ids = sorted({picking["pedido_compra_id"][0] for picking in pickings if picking.get("pedido_compra_id")})
        suppliers_by_purchase = {}
        if purchase_ids:
            purchases = client.execute("purchase.order", "read", purchase_ids, fields=["partner_id"])
            suppliers_by_purchase = {
                purchase["id"]: purchase["partner_id"][1] for purchase in purchases if purchase.get("partner_id")
            }

        moves = client.execute(
            "stock.move",
            "search_read",
            [("picking_id", "in", picking_ids)],
            fields=["picking_id", "product_id"],
        )
        for move in moves:
            if not move.get("product_id") or not move.get("picking_id"):
                continue
            picking = pickings_by_id[move["picking_id"][0]]
            product_info = info[move["product_id"][0]]

            state_priority = AcompanhamentoPedidosService.STAGE_STATE_PRIORITY.get(picking["state"])
            if state_priority is not None:
                position, name = AcompanhamentoPedidosService._stage_of(picking)
                product_info["stage_candidates"].append((position, state_priority, name, picking["state"] != "assigned"))

            if picking.get("pedido_compra_id"):
                product_info["suppliers"].append(suppliers_by_purchase.get(picking["pedido_compra_id"][0], ""))
                product_info["purchases"].append(picking["pedido_compra_id"][0])

        move_lines = client.execute(
            "stock.move.line",
            "search_read",
            [("picking_id", "in", picking_ids), ("lot_id", "!=", False)],
            fields=["product_id", "lot_id"],
        )
        for move_line in move_lines:
            if move_line.get("product_id"):
                info[move_line["product_id"][0]]["lots"].append(move_line["lot_id"][1])

        return info

    @staticmethod
    def list_order_items(client: OdooClient, order_id: int) -> Dict[str, Any]:
        """Retorna os itens (sale.order.line) de um pedido de venda com as informações de inventário."""
        try:
            # A data de entrega dos itens é a do pedido de venda (data_entrega).
            orders = client.execute(
                "sale.order",
                "search_read",
                [("id", "=", order_id)],
                fields=["data_entrega"],
            )
            delivery_date = orders[0].get("data_entrega") if orders else None

            lines = client.execute(
                "sale.order.line",
                "search_read",
                [("order_id", "=", order_id), ("display_type", "=", False)],
                fields=AcompanhamentoPedidosService.SALE_ORDER_LINE_FIELDS,
                order="sequence asc, id asc",
            )

            product_ids = sorted({line["product_id"][0] for line in lines if line.get("product_id")})
            codes_by_product = {}
            if product_ids:
                products = client.execute("product.product", "read", product_ids, fields=["default_code"])
                codes_by_product = {product["id"]: product.get("default_code") or "" for product in products}

            picking_info = AcompanhamentoPedidosService._picking_info_by_product(client, order_id)
        except (OSError, xmlrpc.client.Error) as error:
            raise AcompanhamentoPedidosService._odoo_error(error, "os itens do pedido de venda") from error

        fmt = AcompanhamentoPedidosService
        items = []
        for line in lines:
            product = line.get("product_id")
            product_id = product[0] if product else None
            product_info = picking_info.get(product_id) or fmt._empty_product_info()
            stage, waiting = fmt._current_stage(product_info["stage_candidates"])

            items.append(
                {
                    "id": line["id"],
                    "order_name": line["order_id"][1] if line.get("order_id") else "",
                    "stage": stage,
                    "stage_waiting": waiting,
                    "data_entrega": fmt._format_date(delivery_date),
                    "delivery_status": fmt._delivery_status(delivery_date),
                    "product_id": product_id,
                    "product_code": codes_by_product.get(product_id) or (product[1] if product else ""),
                    "product_name": product[1] if product else "",
                    "quantity": line.get("product_uom_qty") or 0.0,
                    "qty_invoiced": line.get("qty_invoiced") or 0.0,
                    "uom": line["product_uom"][1] if line.get("product_uom") else "",
                    "supplier": fmt._join(product_info["suppliers"]),
                    "requires_certificate": "Sim" if line.get("emite_certificado") else "Não",
                    # Quantidade a comprar será implementada depois.
                    "qty_to_buy": "",
                    # A ordem de compra é consultada sob demanda (botão CONSULTAR).
                    "has_purchase_order": bool(product_info["purchases"]),
                    "lot": fmt._join(product_info["lots"]),
                    "customer_order": line.get("l10n_br_pedido_compra") or "",
                    "customer_product_code": line.get("codigo_item_cliente") or "",
                }
            )

        return {"order_id": order_id, "items": items}

    ####################################
    #  ORDEM DE COMPRA DE UM ITEM (modal "CONSULTAR")
    ####################################
    #
    #  Os pedidos de compra do item são os pedido_compra_id dos pickings
    #  do pedido de venda que movimentam o produto. A quantidade recebida
    #  vem das movimentações do recebimento (Recebimento Fiscal) de cada
    #  pedido de compra, com o mesmo campo usado no InventoryService.
    #
    ####################################

    # Tipo de operação do recebimento das compras (etapa Recebimento Fiscal).
    RECEIPT_PICKING_TYPE_ID = 93

    @staticmethod
    def _received_quantity_field(client: OdooClient) -> Optional[str]:
        """Campo de quantidade recebida do stock.move (varia conforme a versão do Odoo)."""
        move_fields = client.execute("stock.move", "fields_get", attributes=["type"])
        return next((field for field in ("quantity", "quantity_done") if field in move_fields), None)

    @staticmethod
    def _tags_by_purchase(client: OdooClient, purchase_ids: List[int], product_id: int) -> Dict[int, List[str]]:
        """
        Etiquetas (posição do pedido) das linhas do pedido de compra do produto.
        O tag_ids fica no purchase.order.line e aponta para purchase.order.line.tag.
        """
        purchase_lines = client.execute(
            "purchase.order.line",
            "search_read",
            [("order_id", "in", purchase_ids), ("product_id", "=", product_id)],
            fields=["order_id", "tag_ids"],
        )
        tag_ids = sorted({tag_id for line in purchase_lines for tag_id in line.get("tag_ids") or []})
        names = {}
        if tag_ids:
            tags = client.execute("purchase.order.line.tag", "read", tag_ids, fields=["display_name"])
            names = {tag["id"]: tag["display_name"] for tag in tags}

        tags_by_purchase: Dict[int, List[str]] = defaultdict(list)
        for line in purchase_lines:
            for tag_id in line.get("tag_ids") or []:
                tags_by_purchase[line["order_id"][0]].append(names.get(tag_id, ""))
        return {purchase_id: list(dict.fromkeys(filter(None, tags))) for purchase_id, tags in tags_by_purchase.items()}

    @staticmethod
    def get_item_purchase_orders(client: OdooClient, order_id: int, product_id: int) -> Dict[str, Any]:
        """Retorna os pedidos de compra ligados a um item (produto) do pedido de venda."""
        try:
            pickings = client.execute(
                "stock.picking",
                "search_read",
                [("pedido_venda_id", "=", order_id), ("state", "!=", "cancel"), ("pedido_compra_id", "!=", False)],
                fields=["pedido_compra_id"],
            )
            purchase_by_picking = {picking["id"]: picking["pedido_compra_id"][0] for picking in pickings}
            purchase_ids: List[int] = []
            if purchase_by_picking:
                moves = client.execute(
                    "stock.move",
                    "search_read",
                    [("picking_id", "in", list(purchase_by_picking)), ("product_id", "=", product_id)],
                    fields=["picking_id"],
                )
                purchase_ids = list(dict.fromkeys(purchase_by_picking[move["picking_id"][0]] for move in moves))
            if not purchase_ids:
                return {"purchase_orders": []}

            # Número (name), fornecedor (partner_id, índice [1]) e data de entrega (date_planned) do purchase.order.
            purchases = client.execute("purchase.order", "read", purchase_ids, fields=["name", "partner_id", "date_planned"])
            tags_by_purchase = AcompanhamentoPedidosService._tags_by_purchase(client, purchase_ids, product_id)

            # Quantidade recebida do produto no recebimento de cada pedido de compra.
            received_by_purchase: Dict[int, float] = defaultdict(float)
            received_field = AcompanhamentoPedidosService._received_quantity_field(client)
            receipts = client.execute(
                "stock.picking",
                "search_read",
                [
                    ("pedido_compra_id", "in", purchase_ids),
                    ("picking_type_id", "=", AcompanhamentoPedidosService.RECEIPT_PICKING_TYPE_ID),
                    ("state", "!=", "cancel"),
                ],
                fields=["pedido_compra_id"],
            )
            purchase_by_receipt = {receipt["id"]: receipt["pedido_compra_id"][0] for receipt in receipts}
            if purchase_by_receipt and received_field:
                receipt_moves = client.execute(
                    "stock.move",
                    "search_read",
                    [("picking_id", "in", list(purchase_by_receipt)), ("product_id", "=", product_id)],
                    fields=["picking_id", received_field],
                )
                for move in receipt_moves:
                    received_by_purchase[purchase_by_receipt[move["picking_id"][0]]] += move.get(received_field) or 0.0
        except (OSError, xmlrpc.client.Error) as error:
            raise AcompanhamentoPedidosService._odoo_error(error, "a ordem de compra do item") from error

        purchases_by_id = {purchase["id"]: purchase for purchase in purchases}
        return {
            "purchase_orders": [
                {
                    "id": purchase_id,
                    "name": purchases_by_id[purchase_id].get("name") or "",
                    "supplier": (purchases_by_id[purchase_id].get("partner_id") or [None, ""])[1],
                    "delivery_date": AcompanhamentoPedidosService._format_date(purchases_by_id[purchase_id].get("date_planned")),
                    "delivery_status": AcompanhamentoPedidosService._delivery_status(purchases_by_id[purchase_id].get("date_planned")),
                    "tags": tags_by_purchase.get(purchase_id, []),
                    # Posição do alerta de qualidade será implementada depois.
                    "quality_alert": "",
                    "received_quantity": received_by_purchase.get(purchase_id, 0.0),
                }
                for purchase_id in purchase_ids
                if purchase_id in purchases_by_id
            ]
        }
