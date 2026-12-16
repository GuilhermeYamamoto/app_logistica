"""Serviço de inventário."""

from typing import Any, Dict, List
from fastapi import HTTPException, status
from collections import defaultdict
import ast
import xmlrpc.client
from app.core.auth import OdooClient
import json
import uuid
import re
import requests
from html import unescape


class InventoryService:
    """Serviço responsável por lógica de inventário."""

    READY_TO_PRINT_STAGE_ID = 1480
    PRE_SEPARACAO_STAGE_ID = 119
    # Marcador "ESTOQUE" dos pickings do recebimento qualidade.
    STOCK_TAG_ID = 35

    @staticmethod
    def get_required_photo_count(picking: Dict[str, Any] | None) -> int:
        if not picking:
            return 3

        state = str(picking.get("state") or "").strip().lower()
        if state != "assigned":
            return 3

        picking_type_id = picking.get("picking_type_id")
        if isinstance(picking_type_id, (list, tuple)) and picking_type_id:
            picking_type_id = picking_type_id[0]

        if int(picking_type_id or 0) != 137:
            return 3

        beneficio = picking.get("x_studio_possui_beneficiamento")
        if beneficio in (True, 1, "1", "true", "True"):
            return 2

        return 3

    @staticmethod
    def get_inventory_stages() -> List[Dict[str, Any]]:
        """Retorna as etapas de inventário."""
        return [
            {
                "key": "recebimento-fiscal",
                "name": "Recebimento Fiscal",
                "picking_type_id": 93,
                "template": "stock_picking/recebimento_fiscal.html",
            },
            {
                "key": "recebimento-qualidade",
                "name": "Recebimento Qualidade",
                "picking_type_id": 137,
                "template": "stock_picking/recebimento_qualidade.html",
            },
            {
                "key": "pre-separacao",
                "name": "Pré-Separação",
                "picking_type_id": 119,
                "template": "stock_picking/pre_separacao.html",
            },
            {
                "key": "separacao",
                "name": "Separação",
                "picking_type_id": 120,
                "template": "stock_picking/separacao.html",
            },
            {
                "key": "estocagem",
                "name": "Estocagem",
                "picking_type_id": 147,
                "template": "stock_picking/estocagem.html",
            },
            {
                "key": "conferencia-separacao",
                "name": "Conferência Separação",
                "picking_type_id": 1200, #Esse picking_type_id nao existe no Odoo, mas é usado no FastAPI para diferenciar a etapa de conferencia de separacao e separacao, que no Odoo são realizadas no mesmo picking_type_id (120)
                "template": "stock_picking/conferencia_separacao.html",
            },
            {
                "key": "empacotamento",
                "name": "Empacotamento",
                "picking_type_id": 148,
                "template": "stock_picking/empacotamento.html",
            },
            {
                "key": "armazenamento-expedicao",
                "name": "Armazenamento Expedição",
                "picking_type_id": 1390, # Esse picking_type_id nao existe no Odoo, mas é usado no FastAPI para diferenciar a etapa de armazenamento e conferencia da expedicao, que no Odoo são realizadas no mesmo picking_type_id (139)
                "template": "stock_picking/armazenamento_expedicao.html",
            },
            {
                "key": "conferencia-expedicao",
                "name": "Conferência Expedição",
                "picking_type_id": 139,
                "template": "stock_picking/conferencia_expedicao.html"
            },
            {
                "key": "faturamento",
                "name": "Faturamento",
                "picking_type_id": 134,
                "template": "stock_picking/faturamento.html"
            },
            {
                "key": "beneficiamento",
                "name": "Beneficiamento",
                "picking_type_id": 274, # O beneficiamento lê o modelo "beneficiamento" (ver InventoryBeneficiamentoService), não stock.picking
                "template": "stock_picking/beneficiamento.html"
            },
            {
                "key": "entrega-retira",
                "name": "Entrega Retira",
                "picking_type_id": 140,
                "template": "stock_picking/entrega_retira.html"
            }
        ]

    ####################################
    #  LISTAR OS PICKINGS DE CADA ETAPA
    ####################################
    #
    #  Consulta os pickings do Odoo pertencentes ao tipo de operação
    #  informado. Também consulta os movimentos relacionados a cada
    #  picking para obter os produtos e as quantidades esperadas e
    #  recebidas.
    #
    #  Ao final, organiza os dados em um formato simplificado para
    #  utilização pelo frontend.
    #
    ####################################
    @staticmethod
    def list_stage_records(client: OdooClient, picking_type_id: int) -> Dict[str, Any]:
        if picking_type_id == InventoryService.READY_TO_PRINT_STAGE_ID:
            return InventoryService.list_ready_to_print_records(client)

        try:
            pickings = None
            if picking_type_id == 140:
                pickings = client.execute(
                    "stock.picking",
                    "search_read",
                    [
                        ("picking_type_id", "=", picking_type_id),
                        ("state", "=", "assigned"),
                    ],
                    fields=[
                        "name",
                        "origin",
                        "partner_id",
                        "state",
                        "scheduled_date",
                        "move_ids_without_package",
                        "move_line_ids_without_package",
                        "fotos_count",
                        "pedido_compra_id",
                        "pedido_venda_id",
                        "parent_dfe_nfe_infnfe_ide_nnf",
                        "user_id",
                        "tag_ids",
                        "batch_id",
                        "carrier_id",
                        "picking_type_id",
                        "x_studio_possui_beneficiamento",
                    ],
                    order="scheduled_date asc, id asc",
                )
            elif picking_type_id not in [120, 1200, 139, 1390]: # As etapas listadas tem particularidades (são divididas em duas etapas no FastAPI, mas no Odoo são realizadas no mesmo picking_type_id)
                pickings = client.execute("stock.picking", "search_read", [("picking_type_id", "=", picking_type_id), ("state", "=", "assigned")], fields=["name", "origin", "partner_id", "state", "scheduled_date", "move_ids_without_package", "move_line_ids_without_package", "fotos_count", "pedido_compra_id", "pedido_venda_id", "parent_dfe_nfe_infnfe_ide_nnf", "user_id", "tag_ids", "divergencia_peso_picking", "x_studio_local_do_material", "carrier_id", "picking_type_id", "x_studio_possui_beneficiamento"], order="scheduled_date asc, id asc")
            else:
                if picking_type_id == 120: # Separação
                    pickings = client.execute("stock.picking", "search_read", [("picking_type_id", "=", picking_type_id), ("state", "in", ["assigned"]), ("tag_ids", "not ilike", [32])], fields=["name", "origin", "partner_id", "state", "scheduled_date", "move_ids_without_package", "move_line_ids_without_package", "fotos_count", "pedido_compra_id", "pedido_venda_id", "parent_dfe_nfe_infnfe_ide_nnf", "user_id", "tag_ids", "divergencia_peso_picking","x_studio_local_do_material", "carrier_id"], order="scheduled_date asc, id asc")
                elif picking_type_id == 1200: # Etapa criada apenas para diferenciar a conferencia de separacao da separacao, que no Odoo são realizadas no mesmo picking_type_id (120)
                    pickings = client.execute("stock.picking", "search_read", [("picking_type_id", "=", 120), ("state", "in", ["assigned"]), ("tag_ids", "ilike", [32])], fields=["name", "origin", "partner_id", "state", "scheduled_date", "move_ids_without_package", "move_line_ids_without_package", "fotos_count", "pedido_compra_id", "pedido_venda_id", "parent_dfe_nfe_infnfe_ide_nnf", "user_id", "tag_ids", "x_studio_local_do_material", "carrier_id"], order="scheduled_date asc, id asc")
                elif picking_type_id == 139: # Conferencia da Expedicao
                    pickings = client.execute("stock.picking", "search_read", [("picking_type_id", "=", picking_type_id), ("state", "in", ["assigned"]), ("x_studio_local_definido", "=", True)], fields=["name", "origin", "partner_id", "state", "scheduled_date", "move_ids_without_package", "move_line_ids_without_package", "fotos_count", "pedido_compra_id", "pedido_venda_id", "parent_dfe_nfe_infnfe_ide_nnf", "user_id", "tag_ids","x_studio_local_do_material", "carrier_id"], order="scheduled_date asc, id asc")
                elif picking_type_id == 1390: # Etapa criada apenas para diferenciar a conferencia da expedicao da armazenagem, que no Odoo são realizadas no mesmo picking_type_id (139)
                    pickings = client.execute("stock.picking", "search_read", [("picking_type_id", "=", 139), ("state", "in", ["assigned"]), ("x_studio_local_definido", "=", False)], fields=["name", "origin", "partner_id", "state", "scheduled_date", "move_ids_without_package", "move_line_ids_without_package", "fotos_count", "pedido_compra_id", "pedido_venda_id", "parent_dfe_nfe_infnfe_ide_nnf", "user_id", "tag_ids","x_studio_local_do_material", "carrier_id"], order="scheduled_date asc, id asc")

            # Recebimento qualidade: conta as fotos direto no Odoo
            # (stock.picking.picture + campo "picture" do ponto de controle).
            # Assim as fotos replicadas no ponto de controle a partir do outro
            # picking (estoque/demanda) do mesmo pedido de venda e mesmo item
            # também liberam a validação, mesmo que não apareçam em fotos_count.
            picture_counts: Dict[int, int] = defaultdict(int)
            check_photo_counts: Dict[int, int] = defaultdict(int)
            if picking_type_id == 137 and pickings:
                picture_counts, check_photo_counts = InventoryService.count_quality_photos(
                    client,
                    [picking["id"] for picking in pickings],
                )

            # Recebimento qualidade: tratamento superficial exibido na tarja do card.
            surface_treatments: Dict[int, str] = {}
            if picking_type_id == 137 and pickings:
                surface_treatments = InventoryService.list_surface_treatments(
                    client,
                    [picking["id"] for picking in pickings],
                )

            batch_ids = list({
                picking["batch_id"][0]
                for picking in pickings
                if picking.get("batch_id")
            })
            batches_by_id = {}
            if batch_ids:
                batches = client.execute(
                    "stock.picking.batch",
                    "search_read",
                    [("id", "in", batch_ids)],
                    fields=[
                        "id",
                        "x_studio_numero_nf",
                        "x_studio_local_material",
                        "x_studio_peso_nf",
                        "x_studio_volumes_nf",
                        "x_studio_data_emissao_nf",
                        "x_studio_transportadora_nf",
                        "x_studio_endereco_entrega_nf",
                        "x_studio_municipio_nf",
                        "x_studio_uf_nf",
                        "foto_canhoto_assinado",
                    ],
                )
                batches_by_id = {batch["id"]: batch for batch in batches}

            # Busca os pickings que estão aguardando para entrar na etapa
            waiting_picking_type_id = (
                120 if picking_type_id == 1200 else picking_type_id
            )

            waiting_pickings = client.execute(
                "stock.picking",
                "search_read",
                [
                    ("picking_type_id", "=", waiting_picking_type_id),
                    ("state", "=", "waiting"),
                ],
                fields=["id", "pedido_venda_id"],
            )

            # Conta quantos pickings waiting existem por Pedido de Venda
            waiting_counts_by_pv = defaultdict(int)

            for waiting_picking in waiting_pickings:
                pedido_venda = waiting_picking.get("pedido_venda_id")

                if pedido_venda:
                    pedido_venda_id = pedido_venda[0]
                    waiting_counts_by_pv[pedido_venda_id] += 1

            pedido_venda_ids = {
                picking["pedido_venda_id"][0]
                for picking in pickings
                if picking.get("pedido_venda_id")
            }

            # Pré-separação: a data de entrega exibida é a do pedido de venda,
            # e os PVs aparecem na ordem dessa data (sem data por último).
            sale_delivery_dates: Dict[int, str] = {}
            if picking_type_id == InventoryService.PRE_SEPARACAO_STAGE_ID and pedido_venda_ids:
                sale_orders = client.execute(
                    "sale.order",
                    "search_read",
                    [("id", "in", list(pedido_venda_ids))],
                    fields=["data_entrega"],
                )
                sale_delivery_dates = {
                    order["id"]: order["data_entrega"]
                    for order in sale_orders
                    if order.get("data_entrega")
                }

                def delivery_sort_key(picking: Dict[str, Any]):
                    pedido_venda = picking.get("pedido_venda_id")
                    delivery_date = sale_delivery_dates.get(pedido_venda[0]) if pedido_venda else None
                    return (delivery_date is None, delivery_date or "")

                pickings.sort(key=delivery_sort_key)

            total_counts_by_pv = defaultdict(int)
            conferido_counts_by_pv = defaultdict(int)
            stage_counts_by_pv = defaultdict(int)

            for picking in pickings:
                pedido_venda = picking.get("pedido_venda_id")
                if pedido_venda:
                    stage_counts_by_pv[pedido_venda[0]] += 1

            # Etapas que agrupam os pickings por pedido de venda e exibem o total do PV.
            if (
                picking_type_id in [120, 1200, 139, 1390, 134] and
                pedido_venda_ids
            ):
                total_pickings = client.execute(
                    "stock.picking",
                    "search_read",
                    [
                        ("picking_type_id", "=", 139 if picking_type_id == 1390 else waiting_picking_type_id),
                        ("pedido_venda_id", "in", list(pedido_venda_ids)),
                        ("state", "!=", "cancel"),
                    ],
                    fields=["pedido_venda_id", "tag_ids"],
                )

                for total_picking in total_pickings:
                    pedido_venda = total_picking.get("pedido_venda_id")

                    if pedido_venda:
                        pedido_venda_id = pedido_venda[0]
                        total_counts_by_pv[pedido_venda_id] += 1

                        if (
                            picking_type_id == 1200 and
                            29 in total_picking.get("tag_ids", [])
                        ):
                            conferido_counts_by_pv[pedido_venda_id] += 1

            volumes_by_origin = {}
            if picking_type_id == 139:
                origins = {picking.get("origin") for picking in pickings if picking.get("origin")}
                if origins:
                    origin_pickings = client.execute("stock.picking", "search_read", [
                            ("origin", "in", list(origins)),
                            ("state", "=", "assigned"),
                            ("picking_type_id", "=", 139)],
                        fields=["origin", "move_line_ids_without_package"],
                    )

                    origin_move_line_ids = [move_line_id for origin_picking in origin_pickings for move_line_id in origin_picking.get("move_line_ids_without_package", [])]
                    
                    origin_move_lines = []
                    if origin_move_line_ids:
                        origin_move_lines = client.execute("stock.move.line", "search_read", [("id", "in", origin_move_line_ids)], fields=["picking_id", "peso", "package_id", "result_package_id"])

                    picking_origins = {picking["id"]: picking.get("origin") for picking in origin_pickings}
                    volumes_by_origin = {origin: {"volumes": set(), "weight": 0.0} for origin in origins}
                    for move_line in origin_move_lines:
                        origin = picking_origins.get((move_line.get("picking_id") or [None])[0])
                        if not origin:
                            continue

                        package = (move_line.get("package_id") or move_line.get("result_package_id"))
                        if package:
                            volumes_by_origin[origin]["volumes"].add(package[0])
                        try:
                            volumes_by_origin[origin]["weight"] += float(move_line.get("peso") or 0)
                        except (TypeError, ValueError):
                            continue

            move_ids = [move_id for picking in pickings for move_id in picking["move_ids_without_package"]]
            
            move_line_ids = [move_line_id for picking in pickings for move_line_id in picking["move_line_ids_without_package"]]
            
            move_lines_by_id = {}
            if move_line_ids:
                move_line_fields = [
                    "id",
                    "picking_id",
                    "product_id",
                    "peso",
                    "qty_done",
                    "package_type_id",
                    "package_id",
                    "result_package_id",
                    "lot_id",
                    "product_uom_id",
                    "referencia_interna",
                    "location_dest_id",
                    "gerar_pacote",
                ]
                move_lines = client.execute("stock.move.line", "search_read", [("id", "in", move_line_ids)], fields=move_line_fields)
                move_lines_by_id = {move_line["id"]: move_line for move_line in move_lines}
            
            moves_by_picking: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
            received_quantity_field = None
            if move_ids:
                move_fields = client.execute("stock.move", "fields_get")
                received_quantity_field = next((field for field in ("quantity", "quantity_done") if field in move_fields), None)
                fields = [
                    "picking_id",
                    "product_id",
                    "product_uom_qty",
                    "move_dest_ids",
                    "location_dest_id",
                ]
                if received_quantity_field is not None:
                    fields.append(received_quantity_field)
                moves = client.execute("stock.move", "search_read", [("id", "in", move_ids)], fields=fields)

                for move in moves:
                    moves_by_picking[move["picking_id"][0]].append(move)

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Não foi possível consultar os pickings da etapa solicitada")) from error

        destination_move_ids = list({
            move_dest_id
            for moves in moves_by_picking.values()
            for move in moves
            for move_dest_id in move.get("move_dest_ids", [])
        })
        destination_moves_by_id: Dict[int, Dict[str, Any]] = {}
        if destination_move_ids:
            destination_moves = client.execute("stock.move", "search_read", [("id", "in", destination_move_ids)], fields=["id", "location_dest_id"])
            destination_moves_by_id = {move["id"]: move for move in destination_moves}
    
        records = []
        for picking in pickings:
            moves = moves_by_picking[picking["id"]]
            batch = batches_by_id.get(
                picking["batch_id"][0]
                if picking.get("batch_id")
                else None,
                {},
            )
            product_names = [move["product_id"][1] for move in moves if move["product_id"]]
            expected_quantity = sum(move["product_uom_qty"] for move in moves)
            received_quantity = sum(move.get(received_quantity_field, 0) for move in moves)
            local = None
            if picking_type_id == 137:
                for move in moves:
                    for move_dest_id in move.get("move_dest_ids", []):
                        destination_move = destination_moves_by_id.get(move_dest_id, {})
                        location_dest = destination_move.get("location_dest_id")
                        if location_dest:
                            if isinstance(location_dest, (list, tuple)):
                                local = location_dest[1] if len(location_dest) > 1 else str(location_dest[0])
                            else:
                                local = str(location_dest)
                            break
                    if local:
                        break
            else:
                for move_line_id in picking["move_line_ids_without_package"]:
                    move_line = move_lines_by_id.get(move_line_id, {})
                    location_dest = move_line.get("location_dest_id")
                    if location_dest:
                        if isinstance(location_dest, (list, tuple)):
                            local = (
                                location_dest[1]
                                if len(location_dest) > 1
                                else str(location_dest[0])
                            )
                        else:
                            local = str(location_dest)
                        break

                if not local:
                    local = picking["x_studio_local_do_material"]

            if picking_type_id == 119:
                local = picking["x_studio_local_do_material"]


            barcode_registered = bool(local)
            partner = picking["pedido_compra_id"]
            cliente = picking["partner_id"]
            nf_number = picking["parent_dfe_nfe_infnfe_ide_nnf"]

            picking_move_lines = [move_lines_by_id[line_id] for line_id in picking.get("move_line_ids_without_package", []) if line_id in move_lines_by_id]
            product_uom_name = None
            for move_line in picking_move_lines:
                product_uom = move_line.get("product_uom_id")
                if isinstance(product_uom, (list, tuple)) and len(product_uom) > 1 and product_uom[1]:
                    product_uom_name = product_uom[1]
                    break

            volume_ids = {package[0] for move_line in picking_move_lines if (package := move_line.get("result_package_id"))}
            material_locations = []
            material_location_ids = set()
            total_weight = 0.0

            for move_line in picking_move_lines:
                try:
                    total_weight += float(move_line.get("peso") or 0)
                except (TypeError, ValueError):
                    continue

                location_dest = move_line.get("location_dest_id")
                if not location_dest:
                    continue

                location_id = (
                    location_dest[0]
                    if isinstance(location_dest, (list, tuple))
                    else location_dest
                )
                location_name = (
                    location_dest[1]
                    if isinstance(location_dest, (list, tuple)) and len(location_dest) > 1
                    else str(location_dest)
                )

                if location_id not in material_location_ids:
                    material_location_ids.add(location_id)
                    material_locations.append(location_name)

            photo_relation = picking.get("fotos_count") or []
            if isinstance(photo_relation, (list, tuple)):
                photo_count = len(photo_relation)
            else:
                photo_count = int(photo_relation or 0)
            photo_count = max(photo_count, picture_counts.get(picking["id"], 0))
            check_photo_count = check_photo_counts.get(picking["id"], 0)
            photo_count = max(photo_count, check_photo_count)

            carrier_data = picking.get("carrier_id")
            carrier_id = None
            carrier_name = None
            if isinstance(carrier_data, (list, tuple)):
                if carrier_data:
                    carrier_id = carrier_data[0]
                    carrier_name = carrier_data[1] if len(carrier_data) > 1 else None
            elif carrier_data:
                carrier_name = str(carrier_data)

            required_photo_count = InventoryService.get_required_photo_count(picking)

            record = {
                "nf_number": nf_number,
                "id": picking["id"],
                "origin": picking.get("origin"),
                "pv": f'{picking["name"]} - NF {nf_number}' if nf_number else picking["name"],
                "reference": picking["name"],
                "client": (partner[1] if partner else "Sem fornecedor"),
                "partner": (cliente[1]) if cliente else "Sem cliente",
                "product": (", ".join(product_names) or "Sem produtos"),
                "product_id": (
                    next(
                        (
                            move_line.get("product_id")
                            for move_line in picking_move_lines
                            if move_line.get("product_id")
                        ),
                        None,
                    )
                ),
                "product_uom": product_uom_name or "UN",
                "expectedQuantity": expected_quantity,
                "receivedQuantity": received_quantity,
                "validated": (picking["state"] == "done"),
                "state": picking["state"],
                "picking_type_id": (
                    picking["picking_type_id"][0]
                    if picking.get("picking_type_id")
                    and isinstance(picking.get("picking_type_id"), (list, tuple))
                    else picking.get("picking_type_id")
                ),
                "x_studio_possui_beneficiamento": picking.get("x_studio_possui_beneficiamento", False),
                # Preenchido só no recebimento qualidade (tarja do card).
                "surfaceTreatment": surface_treatments.get(picking["id"]),
                "scheduledDate": picking["scheduled_date"],
                # Data de entrega do pedido de venda (preenchida só na pré-separação).
                "saleDeliveryDate": (
                    sale_delivery_dates.get(picking["pedido_venda_id"][0])
                    if picking.get("pedido_venda_id")
                    else None
                ),
                "photoCount": photo_count,
                "requiredPhotoCount": required_photo_count,
                "photosRegistered": (
                    photo_count >= required_photo_count
                    or check_photo_count > 0
                ),
                "barcodeRegistered": bool(barcode_registered),
                "local": local,
                "cliente": (cliente[1] if cliente else "Cliente não definido"),
                "userId": (
                    picking["user_id"][0]
                    if picking.get("user_id")
                    else None
                ),

                "userName": (
                    picking["user_id"][1]
                    if picking.get("user_id")
                    else None
                ),
                "tagIds": picking.get("tag_ids", []),

                "pedido_venda_id": (
                    picking["pedido_venda_id"][0]
                    if picking.get("pedido_venda_id")
                    else None
                ),

                "pedido_venda_name": (
                    picking["pedido_venda_id"][1]
                    if picking.get("pedido_venda_id")
                    else None
                ),
                "batch_id": (
                    picking["batch_id"][0]
                    if picking.get("batch_id")
                    else None
                ),
                "batch_name": (
                    picking["batch_id"][1]
                    if picking.get("batch_id")
                    else None
                ),
                "invoiceNumber": batch.get("x_studio_numero_nf"),
                "materialLocation": batch.get("x_studio_local_material"),
                "invoiceWeight": batch.get("x_studio_peso_nf"),
                "invoiceVolumeCount": batch.get("x_studio_volumes_nf"),
                "invoiceIssueDate": batch.get("x_studio_data_emissao_nf"),
                "carrier_id": carrier_id,
                "carrier": carrier_name or batch.get("x_studio_transportadora_nf"),
                "deliveryAddress": batch.get("x_studio_endereco_entrega_nf"),
                "deliveryCity": batch.get("x_studio_municipio_nf"),
                "deliveryState": batch.get("x_studio_uf_nf"),
                "canhotoPhoto": batch.get("foto_canhoto_assinado"),
                "move_line_ids_without_package": picking.get("move_line_ids_without_package", []),
                "move_lines": picking_move_lines,
                "volumeCount": len(volume_ids),
                "totalWeight": total_weight,
                "originVolumeCount": len(
                    volumes_by_origin.get(picking.get("origin"), {}).get(
                        "volumes",
                        volume_ids,
                    )
                ),
                "originTotalWeight": volumes_by_origin.get(
                    picking.get("origin"),
                    {},
                ).get("weight", total_weight),
                "materialLocations": material_locations,

                "waitingCount": (
                    waiting_counts_by_pv.get(picking["pedido_venda_id"][0], 0)
                    if picking.get("pedido_venda_id")
                    else 0
                ),
                "totalPickingCount": (
                    total_counts_by_pv.get(picking["pedido_venda_id"][0], 0)
                    if picking.get("pedido_venda_id")
                    else 0
                ),
                "stagePickingCount": (
                    stage_counts_by_pv.get(picking["pedido_venda_id"][0], 0)
                    if picking.get("pedido_venda_id")
                    else 0
                ),
                "conferidoCount": (
                    conferido_counts_by_pv.get(
                        picking["pedido_venda_id"][0],
                        0,
                    )
                    if picking.get("pedido_venda_id")
                    else 0
                ),
                "divergencia_peso_picking": picking.get("divergencia_peso_picking", False),
            }

            result_package_ids = client.execute("stock.move.line", "search_read", [("id", "in", move_line_ids)], fields=["result_package_id", "picking_id"])
            if result_package_ids:
                for package in result_package_ids:
                    picking_id = package.get("picking_id")[0]
                    if picking_id == picking.get("id"):
                        if package.get("result_package_id"):
                            record["resultPackageName"] = package.get("result_package_id")[1]
                            break

            records.append(record)

        if picking_type_id == 137:
            records = InventoryService.group_stock_and_sale_records(records, moves_by_picking)

        return {"picking_type_id": picking_type_id, "records": records}

    ####################################
    #  TRATAMENTO SUPERFICIAL DO RECEBIMENTO QUALIDADE
    ####################################
    #
    #  Retorna o tratamento superficial de cada picking. O campo
    #  x_studio_tratamento_superficial (char) fica nas linhas de movimentação
    #  (stock.move.line, o move_line_ids do picking). Se as linhas tiverem
    #  tratamentos diferentes, todos são exibidos, sem repetição.
    #
    #  É só informativo (tarja do card), por isso fica fora da consulta
    #  principal: uma falha aqui não impede a listagem dos pickings.
    #
    ####################################
    @staticmethod
    def list_surface_treatments(client, picking_ids: List[int]) -> Dict[int, str]:
        try:
            move_lines = client.execute(
                "stock.move.line",
                "search_read",
                [("picking_id", "in", picking_ids)],
                fields=["picking_id", "x_studio_tratamento_superficial"],
                order="id asc",
            )
        except (OSError, xmlrpc.client.Error) as error:
            print("Erro ao consultar o tratamento superficial:", error)
            return {}

        treatments: Dict[int, List[str]] = defaultdict(list)
        for move_line in move_lines:
            treatment = str(move_line.get("x_studio_tratamento_superficial") or "").strip()
            picking_treatments = treatments[move_line["picking_id"][0]]
            if treatment and treatment not in picking_treatments:
                picking_treatments.append(treatment)

        return {picking_id: ", ".join(names) for picking_id, names in treatments.items() if names}

    ####################################
    #  CONTAR FOTOS DO RECEBIMENTO QUALIDADE
    ####################################
    #
    #  Retorna duas contagens por picking:
    #    - picture_counts: registros de stock.picking.picture (fotos
    #      registradas pelo próprio picking);
    #    - check_counts: pontos de controle (quality.check) com o campo
    #      "picture" preenchido. É nesse campo que chegam as fotos
    #      replicadas do outro picking (estoque/demanda) do mesmo pedido
    #      de venda e mesmo item.
    #
    #  Uma falha nessas consultas não impede a listagem dos pickings.
    #
    ####################################
    @staticmethod
    def count_quality_photos(client, picking_ids: List[int]):
        picture_counts: Dict[int, int] = defaultdict(int)
        check_counts: Dict[int, int] = defaultdict(int)
        if not picking_ids:
            return picture_counts, check_counts

        try:
            pictures = client.execute(
                "stock.picking.picture",
                "search_read",
                [("picking_id", "in", picking_ids)],
                fields=["picking_id"],
            )
            for picture in pictures:
                if picture.get("picking_id"):
                    picture_counts[picture["picking_id"][0]] += 1
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print("Erro ao contar stock.picking.picture:", error)

        try:
            checks = client.execute(
                "quality.check",
                "search_read",
                [("picking_id", "in", picking_ids), ("picture", "!=", False)],
                fields=["picking_id"],
            )
            for check in checks:
                if check.get("picking_id"):
                    check_counts[check["picking_id"][0]] += 1
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print("Erro ao contar fotos do ponto de controle (quality.check):", error)

        return picture_counts, check_counts

    ####################################
    #  REPLICAR FOTOS DO PONTO DE CONTROLE
    ####################################
    #
    #  No recebimento qualidade, o mesmo item de um pedido de venda pode
    #  chegar em dois pickings: um indo para o estoque e outro para a
    #  demanda. Ao validar um deles, as fotos do ponto de controle
    #  (quality.check.picture) do picking validado são copiadas para os
    #  pontos de controle do outro picking, que ainda não foi validado.
    #
    #  Critério para o outro picking:
    #    - mesmo tipo (137 - Recebimento Qualidade);
    #    - mesmo pedido de venda;
    #    - ainda não validado (estado diferente de done/cancel);
    #    - ponto de controle do mesmo item (product_id).
    #
    #  Cada foto vai para o ponto de controle do mesmo item e, quando
    #  possível, do mesmo ponto de qualidade (point_id). Pontos de
    #  controle que já têm foto não são sobrescritos.
    #
    ####################################
    @staticmethod
    def replicate_quality_check_photos(client, picking_id: int) -> List[int]:
        picking = client.execute(
            "stock.picking",
            "search_read",
            [("id", "=", picking_id)],
            fields=["pedido_venda_id"],
            limit=1,
        )
        if not picking or not picking[0].get("pedido_venda_id"):
            return []
        pedido_venda_id = picking[0]["pedido_venda_id"][0]

        source_checks = client.execute(
            "quality.check",
            "search_read",
            [("picking_id", "=", picking_id), ("picture", "!=", False)],
            fields=["id", "product_id", "point_id", "picture"],
            order="id asc",
        )
        if not source_checks:
            return []

        product_ids = list({
            check["product_id"][0]
            for check in source_checks
            if check.get("product_id")
        })
        if not product_ids:
            return []

        target_picking_ids = client.execute(
            "stock.picking",
            "search",
            [
                ("id", "!=", picking_id),
                ("picking_type_id", "=", 137),
                ("pedido_venda_id", "=", pedido_venda_id),
                ("state", "not in", ["done", "cancel"]),
            ],
        )
        if not target_picking_ids:
            return []

        # Apenas os pontos de controle do mesmo item que ainda estão sem foto.
        target_checks = client.execute(
            "quality.check",
            "search_read",
            [
                ("picking_id", "in", target_picking_ids),
                ("product_id", "in", product_ids),
                ("picture", "=", False),
            ],
            fields=["id", "picking_id", "product_id", "point_id"],
            order="id asc",
        )

        def many2one_id(value):
            return value[0] if isinstance(value, (list, tuple)) and value else None

        checks_by_picking: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
        for check in target_checks:
            target_picking_id = many2one_id(check.get("picking_id"))
            if target_picking_id:
                checks_by_picking[target_picking_id].append(check)

        replicated_picking_ids = []
        for target_picking_id, checks in checks_by_picking.items():
            used_ids = set()
            for source in source_checks:
                product_id = many2one_id(source.get("product_id"))
                point_id = many2one_id(source.get("point_id"))
                candidates = [
                    check for check in checks
                    if check["id"] not in used_ids
                    and many2one_id(check.get("product_id")) == product_id
                ]
                target = next(
                    (c for c in candidates if point_id and many2one_id(c.get("point_id")) == point_id),
                    candidates[0] if candidates else None,
                )
                if not target:
                    continue
                client.execute(
                    "quality.check",
                    "write",
                    [target["id"]],
                    {"picture": source["picture"]},
                )
                used_ids.add(target["id"])

            if used_ids:
                replicated_picking_ids.append(target_picking_id)

        return replicated_picking_ids

    ####################################
    #  AGRUPAR PICKINGS DO MESMO PRODUTO
    ####################################
    #
    #  No recebimento qualidade, o mesmo produto pode chegar em mais de
    #  um picking (ex.: um para estoque e outro para venda). Para o
    #  usuário validar todos os pickings do produto antes de ir para o
    #  próximo, os pickings com os mesmos produtos ficam um abaixo do
    #  outro.
    #
    #  Ordem final:
    #    - os grupos seguem a ordem em que o produto aparece primeiro
    #      (data); dentro do grupo, o picking de estoque (tag 35, a
    #      mesma da tarja "ESTOQUE") vem antes do de venda;
    #    - no final, os grupos que têm apenas pickings de venda.
    #
    #  Exemplo: X(estoque), Y, X(venda)  ->  X(estoque), X(venda), Y
    #
    ####################################
    @staticmethod
    def group_stock_and_sale_records(
        records: List[Dict[str, Any]],
        moves_by_picking: Dict[int, List[Dict[str, Any]]],
    ) -> List[Dict[str, Any]]:
        def is_stock(record: Dict[str, Any]) -> bool:
            return any(
                int(tag_id) == InventoryService.STOCK_TAG_ID
                for tag_id in (record.get("tagIds") or [])
            )

        def product_key(record: Dict[str, Any]):
            product_ids = frozenset(
                move["product_id"][0]
                for move in moves_by_picking.get(record["id"], [])
                if move.get("product_id")
            )
            # Picking sem produto fica sozinho no próprio grupo.
            return product_ids or ("picking", record["id"])

        groups: Dict[Any, List[Dict[str, Any]]] = {}
        for record in records:
            groups.setdefault(product_key(record), []).append(record)

        grouped: List[Dict[str, Any]] = []
        sale_only: List[Dict[str, Any]] = []
        for group in groups.values():
            ordered = [r for r in group if is_stock(r)] + [r for r in group if not is_stock(r)]
            if any(is_stock(r) for r in group):
                grouped.extend(ordered)
            else:
                sale_only.extend(ordered)

        return grouped + sale_only

    @staticmethod
    def list_ready_to_print_records(client: OdooClient) -> Dict[str, Any]:
        """Lista os pickings concluídos da etapa de empacotamento para impressão."""
        try:
            pickings = client.execute(
                "stock.picking",
                "search_read",
                [
                    ("picking_type_id", "=", 148),
                    ("state", "=", "done"),
                    ("tag_ids", "ilike", 33),
                ],
                fields=[
                    "id",
                    "name",
                    "state",
                    "tag_ids",
                    "pedido_venda_id",
                    "move_line_ids",
                ],
                order="id asc",
            )
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar os registros prontos para imprimir",
            ) from error

        move_line_ids = [
            move_line_id
            for picking in pickings
            for move_line_id in picking.get("move_line_ids", [])
        ]
        package_ids_by_picking = defaultdict(list)
        # Nomes com o código interno, usados na pesquisa por código do produto.
        products_by_picking = defaultdict(list)

        if move_line_ids:
            move_lines = client.execute(
                "stock.move.line",
                "search_read",
                [("id", "in", move_line_ids)],
                fields=["picking_id", "product_id", "result_package_id"],
            )
            for move_line in move_lines:
                package = move_line.get("result_package_id")
                picking = move_line.get("picking_id")
                product = move_line.get("product_id")
                if package and picking:
                    package_ids_by_picking[picking[0]].append(package[0])
                if product and picking and product[1] not in products_by_picking[picking[0]]:
                    products_by_picking[picking[0]].append(product[1])

        records = []
        for picking in pickings:
            pedido_venda = picking.get("pedido_venda_id")
            package_ids = package_ids_by_picking.get(picking["id"], [])
            records.append({
                "id": picking["id"],
                "pv": picking.get("name") or f"PV-{picking['id']}",
                "reference": picking.get("name") or f"PV-{picking['id']}",
                "validated": True,
                "state": "done",
                "readyToPrint": True,
                "status": "ready_to_print",
                "pronto_para_imprimir": True,
                "tagIds": picking.get("tag_ids", []),
                "pedido_venda_id": pedido_venda[0] if pedido_venda else None,
                "pedido_venda_name": pedido_venda[1] if pedido_venda else None,
                "product": ", ".join(products_by_picking[picking["id"]]) or "Sem produtos",
                "packageId": package_ids[0] if package_ids else None,
                "packageIds": package_ids,
            })

        return {
            "picking_type_id": InventoryService.READY_TO_PRINT_STAGE_ID,
            "records": records,
        }

        ####################################
    #  LISTAR EMBALAGENS DISPONÍVEIS
    ####################################
    #
    #  Consulta diretamente os tipos de embalagem
    #  cadastrados no Odoo.
    #
    #  Modelo:
    #  stock.package.type
    #
    ####################################
    @staticmethod
    def list_package_types(client: OdooClient):
        try:
            package_types = client.execute(
                "stock.package.type",
                "search_read",
                [],
                fields=[
                    "id",
                    "name",
                ],
            )

            return sorted(
                package_types,
                key=lambda package: (package.get("name") or "").lower(),
            )

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar as embalagens disponíveis.",
            ) from error

        ####################################
    #  MARCAR MOVE LINES PARA PACOTE
    ####################################
    #
    #  Executa o método marcar_para_pacote
    #  diretamente no modelo stock.move.line.
    #
    ####################################

    @staticmethod 
    def marcar_para_pacote(
        client: OdooClient,
        move_line_ids: List[int],
    ):
        if not move_line_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma linha de movimentação foi informada.",
            )

        try:
            result = client.execute(
                "stock.move.line",
                "marcar_para_pacote",
                move_line_ids,
            )

            return {
                "success": True,
                "move_line_ids": move_line_ids,
                "result": result,
            }

        except xmlrpc.client.Fault as e:
            error_message = str(e)
            if "cannot marshal" in error_message:
                print("AVISO: O picking foi marcado, mas não conseguiu serializar o retorno.")
                result = None
            else:
                raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(e))
            return {"success": True, "move_line_ids": move_line_ids, "result": result}

    ####################################
    #  REMOVER MOVE LINES DO PACOTE
    ####################################
    #
    #  Executa o método tirar_do_pacote
    #  diretamente no modelo stock.move.line.
    #
    ####################################

    @staticmethod 
    def tirar_do_pacote(
        client: OdooClient,
        move_line_ids: List[int],
    ):
        if not move_line_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma linha de movimentação foi informada.",
            )

        try:
            results = []

            for move_line_id in move_line_ids:
                result = client.execute(
                    "stock.move.line",
                    "tirar_do_pacote",
                    [move_line_id],
                )

                results.append({
                    "move_line_id": move_line_id,
                    "result": result,
                })

            return {
                "success": True,
                "move_line_ids": move_line_ids,
                "results": results,
            }

        except xmlrpc.client.Fault as e:
            error_message = str(e)
            if "cannot marshal" in error_message:
                print("AVISO: O picking foi desmarcado, mas não conseguiu serializar o retorno.")
                result = None
            else:
                raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(e))
            return {"success": True, "move_line_ids": move_line_ids, "result": result}


    ####################################
    #  GERAR PACOTE
    ####################################
    #
    #  Cria o wizard stock.picking.sale.wizard
    #  e executa o método action_put_in_pack.
    #
    #  Equivalente ao fluxo utilizado no Odoo:
    #
    #  wizard = env["stock.picking.sale.wizard"].create({
    #      "picking_ids": [(6, 0, picking_ids)],
    #      "move_line_ids": [(6, 0, move_line_ids)],
    #      "package_type_id": package_type_id,
    #  })
    #
    #  wizard.action_put_in_pack()
    #
    ####################################

    @staticmethod
    def action_put_in_pack(
        client: OdooClient,
        picking_ids: List[int],
        move_line_ids: List[int],
        package_type_id: int,
    ):
        if not picking_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhum picking foi informado para gerar o pacote.",
            )

        if not move_line_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma move line foi informada para gerar o pacote.",
            )

        if not package_type_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhum tipo de embalagem foi informado.",
            )

        try:
            # Cria o wizard no Odoo.
            wizard_id = client.execute(
                "stock.picking.sale.wizard",
                "create",
                [{
                    "picking_ids": [
                        (6, 0, picking_ids)
                    ],
                    "move_line_ids": [
                        (6, 0, move_line_ids)
                    ],
                    "package_type_id": package_type_id,
                }],
            )

            # Executa a ação responsável por gerar o pacote.
            try:
                if isinstance(wizard_id, (list, tuple)):
                    wizard_id = wizard_id[0]


                    result = client.execute(
                        "stock.picking.sale.wizard",
                        "action_put_in_pack",
                        [wizard_id], context = {"from_empacotar": True,"default_picking_type_id": 148} #Etapa EMPACOTAMENTO}
                    )

                if not wizard_id:
                    raise HTTPException(
                        status_code=status.HTTP_502_BAD_GATEWAY,
                        detail="O Odoo não conseguiu criar o wizard de embalagem.",
                    )

            except xmlrpc.client.Fault as error:
                error_message = str(error)

                # O método pode executar a operação no Odoo,
                # mas não retornar um valor serializável pelo XML-RPC.
                if "cannot marshal" in error_message:
                    print(
                        "AVISO: O pacote foi gerado, "
                        "mas o Odoo não conseguiu serializar o retorno."
                    )

                    result = None

                else:
                    raise

            return {
                "success": True,
                "wizard_id": wizard_id,
                "picking_ids": picking_ids,
                "move_line_ids": move_line_ids,
                "package_type_id": package_type_id,
                "result": result,
            }

        except HTTPException:
            raise

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print(
                "Erro ao gerar pacote no Odoo:",
                error,
            )

            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível gerar o pacote no Odoo.",
            ) from error

    ####################################
    # IMPRESSÃO DA ETIQUETA DO EMPACOTAMENTO
    ####################################
    #
    # Solicita ao Odoo a geração do documento da etiqueta de qualidade/separacao
    # para o picking informado.
    #
    # Após receber os dados do documento e da impressora, retorna os
    # dados para que o navegador envie o arquivo ao dispositivo IoT.
    #
    ####################################
    def print_report_empacotamento(client, pacote):
        try:
            print("==========================================")
            print("INÍCIO DA IMPRESSÃO")
            print("Pacote ID:", pacote)
            print("Client:", type(client))
            # ========================================================
            # CHAMA O IOT_RENDER DO ODOO
            # ========================================================
            print("Chamando ir.actions.report.iot_render...")
            package_id = client.execute("stock.quant.package", "search_read", [("id", "=", pacote)], fields=["name"], limit=1)
            id_etiqueta = 1859 # Etiqueta de Empacotamento
            print("Etiqueta ID:", id_etiqueta)
            #package_id = stock_move_line[0].get("result_package_id")[0]
            package_id = pacote
            resultado = client.execute("ir.actions.report", "iot_render", id_etiqueta, [package_id], {"device_id": "Qualidade - Argox OS-214EX PPLA"})
            print("Resultado recebido do Odoo:")
            print(resultado)
            # ========================================================
            # VALIDA RETORNO DO ODOO
            # ========================================================
            if not resultado:
                raise HTTPException(status_code=500, detail="O Odoo não retornou dados para impressão.")
            if not isinstance(resultado, (list, tuple)):
                raise HTTPException(status_code=500, detail=(f"Resposta inesperada do Odoo: " f"{type(resultado).__name__}"))
            if len(resultado) < 3:
                raise HTTPException(status_code=500, detail=(f"Resposta inválida do Odoo. " f"Esperado pelo menos 3 valores, " f"recebido: {len(resultado)}"))
            # ========================================================
            # SEPARA RETORNO DO IOT_RENDER
            # ========================================================
            iot_host = resultado[0]
            device_identifier = resultado[1]
            pdf_base64 = resultado[2]
            print("IoT Host:", iot_host)
            print("Device:", device_identifier)
            print("Documento recebido:", bool(pdf_base64))
            if not iot_host:
                raise HTTPException(status_code=500, detail="O Odoo não retornou o endereço do IoT.")
            if not device_identifier:
                raise HTTPException(status_code=500, detail="O Odoo não retornou o identificador da impressora.")
            if not pdf_base64:
                raise HTTPException(status_code=500, detail="O Odoo não retornou o documento para impressão.")
            # ========================================================
            # MONTA REQUISIÇÃO PARA O IOT
            # ========================================================
            session_id = str(uuid.uuid4())
            payload = {
                "params": {
                    "data": json.dumps({
                        "document": pdf_base64,
                    }),
                    "device_identifier": device_identifier,
                    "session_id": session_id,
                }
            }

            iot_url = f"https://{iot_host}/hw_drivers/action"

            print("URL do IoT:", iot_url)
            print("Device:", device_identifier)
            print("Session ID:", session_id)

            try:
                resposta = requests.post(
                    iot_url,
                    json=payload,
                    timeout=30,
                    verify=False,
                )

                print("Status HTTP do IoT:", resposta.status_code)
                print("Resposta do IoT:", resposta.text)

                resposta.raise_for_status()

                # Buscar os pickings que estao no pacote
                pickins_empacotados = client.execute("stock.move.line", "search_read", [("result_package_id", "=", pacote)], fields=["picking_id"])
                desmarcar_empacotamento = client.execute("stock.picking", "write", [picking["picking_id"][0] for picking in pickins_empacotados], {"tag_ids": [(3, 33)]}) # Remove a tag de pronto para imprimir)

                return {
                    "success": True,
                    "message": "Etiqueta enviada ao IoT para impressão.",
                    "package_id": pacote,
                    "session_id": session_id,
                    "iot_url": iot_url,
                }

            except requests.RequestException as error:
                print("ERRO AO ENVIAR ETIQUETA AO IOT:", str(error))

                return {
                    "success": False,
                    "message": f"Falha ao enviar etiqueta ao IoT: {error}",
                    "package_id": pacote,
                    "session_id": session_id,
                    "iot_url": iot_url,
                }

        # ============================================================
        # ERRO DO ODOO
        # ============================================================
        except xmlrpc.client.Fault as e:
            print("==========================================")
            print("ERRO XML-RPC DO ODOO")
            print(e)
            print("==========================================")
            raise HTTPException(status_code=502, detail=f"Erro ao executar impressão no Odoo: {str(e)}")
        # ============================================================
        # HTTP EXCEPTION
        # ============================================================
        except HTTPException:
            raise
        # ============================================================
        # ERRO GERAL
        # ============================================================
        except Exception as e:
            print("==========================================")
            print("ERRO GERAL AO IMPRIMIR")
            print(repr(e))
            print("==========================================")
            raise HTTPException(status_code=500, detail=f"Erro ao imprimir etiqueta: {str(e)}")


        
    ####################################
    #  SELECIONAR TODOS (ACTION_SELECT_ALL)
    ####################################
    @staticmethod
    def action_select_all(
        client: OdooClient,
        picking_ids: List[int],
        move_line_ids: List[int],
    ):
        if not picking_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhum picking foi informado para selecionar todos.",
            )

        if not move_line_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma move line foi informada para selecionar todos.",
            )

        try:
            wizard_id = client.execute(
                "stock.picking.sale.wizard",
                "create",
                [{
                    "picking_ids": [
                        (6, 0, picking_ids)
                    ],
                    "move_line_ids": [
                        (6, 0, move_line_ids)
                    ],
                }],
            )

            if isinstance(wizard_id, (list, tuple)):
                wizard_id = wizard_id[0]

            if not wizard_id:
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail="O Odoo não conseguiu criar o wizard para selecionar todos.",
                )

            try:
                result = client.execute(
                    "stock.picking.sale.wizard",
                    "action_select_all",
                    [wizard_id],
                )

            except xmlrpc.client.Fault as error:
                error_message = str(error)

                if "cannot marshal" in error_message:
                    print(
                        "AVISO: As move lines foram selecionadas, "
                        "mas o Odoo não conseguiu serializar o retorno."
                    )

                    result = None

                else:
                    raise

            return {
                "success": True,
                "wizard_id": wizard_id,
                "picking_ids": picking_ids,
                "move_line_ids": move_line_ids,
                "result": result,
            }

        except HTTPException:
            raise

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print(
                "Erro ao selecionar todos no Odoo:",
                error,
            )

            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível selecionar todos os pickings no Odoo.",
            ) from error        

    ####################################
    #  FINALIZAR
    ####################################
    #
    #  Cria o wizard stock.picking.sale.wizard
    #  e executa o método action_finalizar.
    #
    ####################################

    @staticmethod
    def action_finalizar(
        client: OdooClient,
        picking_ids: List[int],
        move_line_ids: List[int],
    ):
        if not picking_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhum picking foi informado para finalizar.",
            )

        if not move_line_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma move line foi informada para finalizar.",
            )

        try:
            # Cria o wizard no Odoo.
            wizard_id = client.execute(
                "stock.picking.sale.wizard",
                "create",
                [{
                    "picking_ids": [
                        (6, 0, picking_ids)
                    ],
                    "move_line_ids": [
                        (6, 0, move_line_ids)
                    ],
                }],
            )

            if isinstance(wizard_id, (list, tuple)):
                wizard_id = wizard_id[0]

            if not wizard_id:
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail="O Odoo não conseguiu criar o wizard de finalização.",
                )

            # Executa action_finalizar no wizard.
            result = None

            try:
                result = client.execute(
                    "stock.picking.sale.wizard",
                    "action_finalizar",
                    [wizard_id],
                )

            except xmlrpc.client.Fault as error:
                error_message = str(error)

                if "cannot marshal" in error_message:
                    print(
                        "AVISO: O picking foi finalizado, "
                        "mas o Odoo não conseguiu serializar o retorno."
                    )
                    result = None
                else:
                    raise

            return {
                "wizard_id": wizard_id,
                "picking_ids": picking_ids,
                "move_line_ids": move_line_ids,
                "result": result,
            }

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print(
                "Erro ao finalizar no Odoo:",
                error,
            )

            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível finalizar no Odoo.",
            ) from error

    ####################################
    #  DOCUMENTO DE ETIQUETA PARA O IOT
    ####################################
    #
    #  Gera no Odoo (ir.actions.report.iot_render) o documento da etiqueta
    #  informada para os registros res_ids e monta a requisição que o
    #  navegador envia ao IoT (/hw_drivers/action).
    #
    #  Retorna {"session_id", "iot_url", "payload"}. Faults do XML-RPC não
    #  são tratados aqui: cada chamador converte o erro na sua mensagem.
    #
    ####################################
    IOT_LABEL_DEVICE = "Qualidade - Argox OS-214EX PPLA"

    @staticmethod
    def render_iot_label(client, report_id, res_ids, device_id=IOT_LABEL_DEVICE):
        resultado = client.execute("ir.actions.report", "iot_render", report_id, res_ids, {"device_id": device_id})
        print("Resultado recebido do Odoo:")
        print(resultado)
        # ========================================================
        # VALIDA RETORNO DO ODOO
        # ========================================================
        if not resultado:
            raise HTTPException(status_code=500, detail="O Odoo não retornou dados para impressão.")
        if not isinstance(resultado, (list, tuple)):
            raise HTTPException(status_code=500, detail=(f"Resposta inesperada do Odoo: " f"{type(resultado).__name__}"))
        if len(resultado) < 3:
            raise HTTPException(status_code=500, detail=(f"Resposta inválida do Odoo. " f"Esperado pelo menos 3 valores, " f"recebido: {len(resultado)}"))
        # ========================================================
        # SEPARA RETORNO DO IOT_RENDER
        # ========================================================
        iot_host = resultado[0]
        device_identifier = resultado[1]
        pdf_base64 = resultado[2]
        print("IoT Host:", iot_host)
        print("Device:", device_identifier)
        print("Documento recebido:", bool(pdf_base64))
        if not iot_host:
            raise HTTPException(status_code=500, detail="O Odoo não retornou o endereço do IoT.")
        if not device_identifier:
            raise HTTPException(status_code=500, detail="O Odoo não retornou o identificador da impressora.")
        if not pdf_base64:
            raise HTTPException(status_code=500, detail="O Odoo não retornou o documento para impressão.")
        # ========================================================
        # MONTA REQUISIÇÃO PARA O IOT
        # ========================================================
        session_id = str(uuid.uuid4())
        payload = {
            "params": {
                "data": json.dumps({
                    "document": pdf_base64,
                }),
                "device_identifier": device_identifier,
                "session_id": session_id,
            }
        }
        iot_url = f"https://{iot_host}/hw_drivers/action"
        print("URL do IoT:", iot_url)
        print("Device:", device_identifier)
        print("Session ID:", session_id)
        return {
            "session_id": session_id,
            "iot_url": iot_url,
            "payload": payload,
        }

    ####################################
    #  IMPRESSÃO DA ETIQUETA DE QUALIDADE ou SEPARAÇÃO
    ####################################
    #
    #  Solicita ao Odoo a geração do documento da etiqueta de qualidade/separacao
    #  para o picking informado.
    #
    # Após receber os dados do documento e da impressora, retorna os
    # dados para que o navegador envie o arquivo ao dispositivo IoT.
    #
    ####################################
    async def print_report(client, picking_id):
        try:
            print("==========================================")
            print("INÍCIO DA IMPRESSÃO")
            print("Picking ID:", picking_id)
            print("Client:", type(client))
            # ========================================================
            # CHAMA O IOT_RENDER DO ODOO
            # ========================================================
            print("Chamando ir.actions.report.iot_render...")
            picking_type_id = client.execute("stock.picking", "search_read", [("id", "=", picking_id)], fields=["picking_type_id"], limit=1)
            id_etiqueta = None
            if picking_type_id[0].get("picking_type_id")[0] == 137:
                id_etiqueta = 1202 # Etiqueta de Qualidade/Recebimento
            elif picking_type_id[0].get("picking_type_id")[0] == 120:
                id_etiqueta = 1367 # Etiqueta de Separação
            print("Etiqueta ID:", id_etiqueta)
            iot_print = InventoryService.render_iot_label(client, id_etiqueta, [picking_id])
            # ========================================================
            # RETORNA OS DADOS PARA O NAVEGADOR
            # ========================================================
            print("==========================================")
            print("DADOS DE IMPRESSÃO GERADOS COM SUCESSO")
            print("==========================================")
            return {
                "success": True,
                "message": "Dados da etiqueta gerados para impressão.",
                "picking_id": picking_id,
                **iot_print,
            }
        # ============================================================
        # ERRO DO ODOO
        # ============================================================
        except xmlrpc.client.Fault as e:
            print("==========================================")
            print("ERRO XML-RPC DO ODOO")
            print(e)
            print("==========================================")
            raise HTTPException(status_code=502, detail=f"Erro ao executar impressão no Odoo: {str(e)}")
        # ============================================================
        # HTTP EXCEPTION
        # ============================================================
        except HTTPException:
            raise
        # ============================================================
        # ERRO GERAL
        # ============================================================
        except Exception as e:
            print("==========================================")
            print("ERRO GERAL AO IMPRIMIR")
            print(repr(e))
            print("==========================================")
            raise HTTPException(status_code=500, detail=f"Erro ao imprimir etiqueta: {str(e)}")
   
    ####################################
    #  MÉTODO PARA VALIDAR PICKING
    ####################################
    #
    #  Executa a validação do picking no Odoo.
    #
    #  Utiliza o método de validação com possibilidade de backorder.
    #  Caso o Odoo valide o picking, mas apresente erro ao serializar
    #  o retorno, a operação é considerada concluída mesmo sem retorno.
    #
    ####################################
    def button_validate(client, picking_id):
        result = None
        picking_type_id = client.execute("stock.picking", "search_read", [("id", "=", picking_id)], fields=["picking_type_id"], limit=1)
        try:
            result = client.execute("stock.picking", "action_validate_with_backorder", [picking_id])
            if picking_type_id[0].get("picking_type_id")[0] == 137:
                # Se o picking for do tipo Recebimento de Qualidade, valida automaticamente o estoque transitorio relacionado.
                InventoryService.valida_estoque_transitorio_automaticamente(client, picking_id)
        except xmlrpc.client.Fault as e:
            error_message = str(e)
            if "cannot marshal" in error_message:
                print("AVISO: O picking foi validado, mas não conseguiu serializar o retorno.")
                result = None
            else:
                raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(e))

        replicated_picking_ids = []
        if picking_type_id and picking_type_id[0].get("picking_type_id") and picking_type_id[0]["picking_type_id"][0] == 137:
            # Recebimento qualidade: replica as fotos do ponto de controle para
            # o outro picking (estoque/demanda) do mesmo pedido de venda e item.
            # Uma falha aqui não desfaz a validação já concluída no Odoo.
            try:
                replicated_picking_ids = InventoryService.replicate_quality_check_photos(client, picking_id)
            except (KeyError, OSError, xmlrpc.client.Error) as error:
                print("Erro ao replicar as fotos do ponto de controle:", error)

        return {
            "success": True,
            "picking_id": picking_id,
            "result": result,
            "replicated_picking_ids": replicated_picking_ids,
        }

    def valida_estoque_transitorio_automaticamente(client, picking_id):
        """
        Valida automaticamente o estoque transitorio relacionado ao picking de qualidade.
        Funcionamento:
        1. Busca o picking de qualidade pelo ID fornecido.
        2. Obtém o nome do picking de qualidade.
        3. Busca os movimentos relacionados ao picking de qualidade.
        4. Para cada movimento, verifica se há um movimento de destino (move_dest_ids).
        5. Se houver um movimento de destino, busca o picking relacionado a esse movimento.
        6. Se o picking de destino for encontrado, chama a ação de validação com backorder para esse picking.
        """
        picking_recebimento_qualidade = client.execute("stock.picking", "search_read", [("picking_type_id", "=", 137), ("id", "=", picking_id)], fields=["name"])
        picking_recebimento_qualidade_name = picking_recebimento_qualidade[0].get("name")
        stock_move_line_qualidade = client.execute("stock.move", "search_read", [("reference", "=", picking_recebimento_qualidade_name)], fields=["id", "move_dest_ids"])
        
        try:
            for move_line in stock_move_line_qualidade:
                move_dest_id = move_line.get("move_dest_ids", [])[0]
    
                if move_dest_id:
                    picking_estoque_transitorio_id = client.execute("stock.move", "search_read", [("id", "=", move_dest_id)], fields=["picking_id"])
                    if picking_estoque_transitorio_id:
                        client.execute("stock.picking", "action_validate_with_backorder", [picking_estoque_transitorio_id[0].get("picking_id")[0]])
        except xmlrpc.client.Fault as e:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Erro ao validar o estoque transitorio automaticamente.")

    ####################################
    #  MÉTODO PARA VALIDAR PICKINGS DE UM PEDIDO
    ####################################
    #
    #  Busca os pickings pendentes da Conferência para Expedição
    #  pertencentes ao mesmo Pedido de Venda e chama a ação nativa
    #  "Validar" do Odoo uma única vez com todo o recordset.
    #
    ####################################
    @staticmethod
    def button_validate_sales_order(client, pedido_venda_id):
        try:
            picking_ids = client.execute(
                "stock.picking",
                "search",
                [
                    ("picking_type_id", "=", 139),
                    ("pedido_venda_id", "=", pedido_venda_id),
                    ("state", "=", "assigned"),
                    ("x_studio_local_definido", "=", True),
                ],
            )

            if not picking_ids:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Nenhum picking pendente foi encontrado para este Pedido de Venda.",
                )

            result = client.execute(
                "stock.picking",
                "button_validate",
                picking_ids,
            )
        except HTTPException:
            raise
        except xmlrpc.client.Fault as error:
            error_message = str(error)
            if "cannot marshal" in error_message:
                print(
                    "AVISO: Os pickings foram validados, mas o Odoo "
                    "não conseguiu serializar o retorno.",
                )
                result = None
            else:
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail=error_message,
                ) from error
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível validar os pickings do Pedido de Venda.",
            ) from error

        return {
            "success": True,
            "pedido_venda_id": pedido_venda_id,
            "picking_ids": picking_ids,
            "result": result,
        }

    ####################################
    #  MÉTODO PARA LISTAR CAUSAS DE NÃO CONFORMIDADE
    ####################################
    #
    #  Consulta no Odoo as causas de não conformidade cadastradas.
    #
    #  Os registros são retornados contendo o ID e o nome da causa,
    #  permitindo que sejam utilizados na criação de alertas de qualidade.
    #
    ####################################
    @staticmethod
    def list_quality_causes(client):
        try:
            causes = client.execute("x_causas_nao_conformid", "search_read", [], fields=["x_name"], order="x_name asc")
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Não foi possível consultar " "as causas de não conformidade.")) from error

        return [
            {
                "id": cause["id"],
                "name": cause.get("x_name") or "Sem descrição"
            }
            for cause in causes
        ]

    ####################################
    #  PRODUTO DO PICKING PARA O ALERTA DE QUALIDADE
    ####################################
    def _get_picking_product_vals(client, picking_id):
        """
        Retorna o produto do picking nos campos do quality.alert
        (product_id e product_tmpl_id), como o Odoo faz ao abrir o alerta
        pelo picking: usa o produto do primeiro movimento.
        """
        try:
            moves = client.execute(
                "stock.move",
                "search_read",
                [("picking_id", "=", picking_id), ("product_id", "!=", False)],
                fields=["product_id"],
                order="id asc",
                limit=1,
            )
            if not moves:
                return {}

            product_id = moves[0]["product_id"][0]
            products = client.execute(
                "product.product",
                "read",
                [product_id],
                fields=["product_tmpl_id"],
            )
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível consultar o produto do picking para o alerta de qualidade.") from error

        vals = {"product_id": product_id}
        product_tmpl = products[0].get("product_tmpl_id") if products else None
        if product_tmpl:
            vals["product_tmpl_id"] = product_tmpl[0]
        return vals

    ####################################
    #  MÉTODO PARA CRIAR ALERTA DE QUALIDADE
    ####################################
    #
    #  Cria um novo alerta de qualidade no Odoo utilizando os dados
    #  recebidos da aplicação.
    #
    #  Os dados são organizados no formato esperado pelo modelo
    #  quality.alert, incluindo as causas de não conformidade associadas.
    #
    ####################################
    def create_quality_alert(client, quality_alert_data):
        """
        Cria um alerta de qualidade no Odoo.
        """
        photos = list(getattr(quality_alert_data, "photos", []) or [])
        image_fields = {
            0: "image4_quality_point",
            1: "image5_quality_point",
            2: "image6_quality_point",
        }

        vals = {
            "picking_id": quality_alert_data.picking_id,
            "reprovacao": quality_alert_data.reprovacao,
            "quantidade_nao_conforme": quality_alert_data.quantidade_nao_conforme,
            "descricao_geral": quality_alert_data.descricao_geral,
            "especificado_quality": quality_alert_data.especificado_quality,
            "encontrado_quality": quality_alert_data.encontrado_quality,
            "causas_qa_id": [(6, 0, quality_alert_data.causas_qa_id)],
        }

        # O create via API não roda o preenchimento automático da tela do
        # Odoo, então o produto do picking precisa ser enviado explicitamente.
        vals.update(InventoryService._get_picking_product_vals(client, quality_alert_data.picking_id))

        for index in range(min(len(photos), 3)):
            photo = photos[index] or ""
            if "," in photo:
                photo = photo.split(",", 1)[1]
            if photo:
                vals[image_fields[index]] = photo

        print(vals)

        try:
            quality_alert = client.execute("quality.alert", "create", [vals])
            return quality_alert
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Erro ao criar alerta de qualidade") from error

    ####################################
    #  MÉTODO PARA ATUALIZAR QUANTIDADE RECEBIDA
    ####################################
    #
    #  Atualiza no Odoo a quantidade efetivamente recebida em um picking.
    #
    #  Primeiro localiza as linhas de movimentação relacionadas ao picking.
    #  Em seguida, atualiza o campo qty_done dessas linhas com a quantidade
    #  recebida informada.
    #
    #  Caso nenhuma linha de movimentação seja encontrada, a operação
    #  é interrompida e retorna um erro.
    #
    ####################################
    def update_received_quantity(client, data):
        try:
            move_lines = client.execute("stock.move.line", "search", [("picking_id", "=", data.picking_id)])
            if not move_lines:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nenhuma linha de movimentação encontrada para o picking.")

            target_move_lines = move_lines
            if getattr(data, "move_line_id", None):
                target_move_lines = [
                    move_line_id for move_line_id in move_lines
                    if move_line_id == data.move_line_id
                ]

            if not target_move_lines:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nenhuma move line foi encontrada para atualizar a quantidade.")

            client.execute("stock.move.line", "write", target_move_lines, {"qty_done": data.received_quantity})
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print(error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Erro ao atualizar a quantidade " "de itens recebidos")) from error

    ####################################
    #  MÉTODO PARA ATUALIZAR Peso do Picking
    ####################################
    #
    #  Atualiza no Odoo o peso do picking.
    #
    #  Primeiro localiza as linhas de movimentação relacionadas ao picking.
    #  Em seguida, atualiza o campo peso dessas linhas com o peso
    #  informado.
    #
    #  Caso nenhuma linha de movimentação seja encontrada, a operação
    #  é interrompida e retorna um erro.
    #
    ####################################
    def update_peso_picking(client, data):
        try:
            move_lines = client.execute("stock.move.line", "search", [("picking_id", "=", data.get("picking_id"))])
            if not move_lines:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nenhuma linha de movimentação encontrada para o picking.")

            target_move_lines = move_lines
            move_line_id = data.get("move_line_id")
            if move_line_id is not None:
                target_move_lines = [
                    move_line_id_value for move_line_id_value in move_lines
                    if move_line_id_value == move_line_id
                ]

            if not target_move_lines:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nenhuma move line foi encontrada para atualizar o peso.")

            client.execute("stock.move.line", "write", target_move_lines, {"peso": data.get("peso_value")})
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print(error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Erro ao atualizar a quantidade " "de itens recebidos")) from error


    ####################################
    #  FOTOS DO PONTO DE CONTROLE DE UM PICKING
    ####################################
    #
    #  Retorna os pontos de controle (quality.check) do picking com o
    #  campo "picture" preenchido — por exemplo, as fotos replicadas do
    #  outro picking (estoque/demanda) do mesmo pedido de venda e item.
    #
    #  Fotos idênticas a uma foto já registrada em stock.picking.picture
    #  do mesmo picking são ignoradas, para não aparecerem em dobro.
    #
    ####################################
    @staticmethod
    def list_quality_check_photos(client, picking_id: int, picture_images: List[str]):
        checks = client.execute(
            "quality.check",
            "search_read",
            [("picking_id", "=", picking_id), ("picture", "!=", False)],
            fields=["id", "picture"],
            order="id asc",
        )
        known_images = set(picture_images or [])
        return [
            check for check in checks
            if check.get("picture") and check["picture"] not in known_images
        ]

    ####################################
    #  MÉTODO PARA LISTAR FOTOS DO PICKING
    ####################################
    #
    #  Retorna as fotos já registradas de um picking, para que o
    #  usuário possa revisá-las, excluí-las ou adicionar novas antes de
    #  validar:
    #    - source "picture": registros de stock.picking.picture;
    #    - source "check": campo "picture" dos pontos de controle
    #      (quality.check) do picking.
    #
    ####################################
    @staticmethod
    def list_picking_photos(client, picking_id: int):
        try:
            pictures = client.execute(
                "stock.picking.picture",
                "search_read",
                [("picking_id", "=", picking_id)],
                fields=["id", "image"],
                order="id asc",
            )
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print("Erro ao consultar stock.picking.picture:", error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Erro ao consultar as fotos no Odoo.") from error

        try:
            check_photos = InventoryService.list_quality_check_photos(
                client,
                picking_id,
                [picture["image"] for picture in pictures if picture.get("image")],
            )
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print("Erro ao consultar as fotos do ponto de controle (quality.check):", error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Erro ao consultar as fotos do ponto de controle no Odoo.") from error

        def to_data_url(image_base64: str) -> str:
            # O Odoo guarda apenas o conteúdo Base64; identifica o tipo
            # pela assinatura para montar a URL exibida no navegador.
            if image_base64.startswith("iVBOR"):
                mime = "image/png"
            elif image_base64.startswith("R0lGOD"):
                mime = "image/gif"
            elif image_base64.startswith("UklGR"):
                mime = "image/webp"
            else:
                mime = "image/jpeg"
            return f"data:{mime};base64,{image_base64}"

        return {
            "picking_id": picking_id,
            "photos": [
                {"id": picture["id"], "source": "picture", "image": to_data_url(picture["image"])}
                for picture in pictures
                if picture.get("image")
            ] + [
                {"id": check["id"], "source": "check", "image": to_data_url(check["picture"])}
                for check in check_photos
            ],
        }

    ####################################
    #  MÉTODO PARA SALVAR FOTOS DO PICKING
    ####################################
    #
    #  Recebe as imagens em Base64 enviadas pelo frontend
    #  e cria um registro para cada foto no modelo
    #  stock.picking.picture.
    #
    #  As fotos somente chegam aqui quando o usuário
    #  confirma "REGISTRAR FOTOS".
    #
    #  Ao alterar fotos já registradas, o frontend envia em
    #  keep_photo_ids as fotos antigas que devem permanecer; as
    #  demais fotos antigas do picking são excluídas do Odoo
    #  (somente depois que as novas forem criadas).
    #
    #  O mesmo vale para as fotos do ponto de controle (quality.check):
    #  keep_check_ids traz as que devem permanecer; nas demais que eram
    #  exibidas no modal, o campo "picture" é limpo.
    #
    ####################################
    @staticmethod
    def save_picking_photos(client, data):
        is_edit = data.keep_photo_ids is not None

        picking_info = client.execute(
            "stock.picking",
            "search_read",
            [("id", "=", data.picking_id)],
            fields=["state", "picking_type_id", "x_studio_possui_beneficiamento"],
            limit=1,
        )
        if not picking_info:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Picking não encontrado.")
        picking_data = picking_info[0]
        if str(picking_data.get("state") or "").strip().lower() in ("done", "cancel"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Não é possível alterar as fotos de um picking já validado.",
            )
        required_photo_count = InventoryService.get_required_photo_count(picking_data)

        # Remove o prefixo "data:image/jpeg;base64," deixando somente o Base64.
        new_photos = []
        for photo in data.photos or []:
            image_base64 = (photo or "").split(",", 1)[1] if "," in (photo or "") else (photo or "")
            if image_base64:
                new_photos.append(image_base64)

        try:
            existing_ids = []
            existing_check_ids = []
            if is_edit:
                existing_pictures = client.execute(
                    "stock.picking.picture",
                    "search_read",
                    [("picking_id", "=", data.picking_id)],
                    fields=["id", "image"],
                )
                existing_ids = [picture["id"] for picture in existing_pictures]
                # Mesmos pontos de controle exibidos no modal (list_picking_photos).
                existing_check_ids = [
                    check["id"]
                    for check in InventoryService.list_quality_check_photos(
                        client,
                        data.picking_id,
                        [picture["image"] for picture in existing_pictures if picture.get("image")],
                    )
                ]
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print("Erro ao consultar as fotos do picking:", error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Erro ao consultar as fotos no Odoo.") from error

        keep_ids = [photo_id for photo_id in (data.keep_photo_ids or []) if photo_id in existing_ids]
        remove_ids = [photo_id for photo_id in existing_ids if photo_id not in keep_ids]
        keep_check_ids = [check_id for check_id in (data.keep_check_ids or []) if check_id in existing_check_ids]
        clear_check_ids = [check_id for check_id in existing_check_ids if check_id not in keep_check_ids]

        total_photos = len(keep_ids) + len(keep_check_ids) + len(new_photos)
        if total_photos == 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nenhuma foto válida foi enviada.")

        if total_photos < required_photo_count:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"É necessário registrar pelo menos {required_photo_count} fotos.",
            )

        # Primeiro registro de picking com beneficiamento: são exigidas 2
        # fotos e a segunda é gravada em duplicidade (3 registros no Odoo).
        if (
            not is_edit
            and required_photo_count == 2
            and str(picking_data.get("state") or "").strip().lower() == "assigned"
            and int(picking_data.get("picking_type_id", [0])[0] if isinstance(picking_data.get("picking_type_id"), (list, tuple)) else picking_data.get("picking_type_id") or 0) == 137
            and picking_data.get("x_studio_possui_beneficiamento") in (True, 1, "1", "true", "True")
            and len(new_photos) == 2
        ):
            new_photos = [new_photos[0], new_photos[1], new_photos[1]]

        try:
            created_ids = []
            for image_base64 in new_photos:
                vals = {
                    "picking_id": data.picking_id,
                    "image": image_base64,
                }
                created_id = client.execute("stock.picking.picture", "create", [vals],)
                created_ids.append(created_id)

            if remove_ids:
                client.execute("stock.picking.picture", "unlink", remove_ids)

            if clear_check_ids:
                client.execute("quality.check", "write", clear_check_ids, {"picture": False})

            return {
                "success": True,
                "message": "Fotos registradas com sucesso.",
                "picking_id": data.picking_id,
                "photo_count": len(keep_ids) + len(keep_check_ids) + len(created_ids),
                "photo_ids": created_ids,
                "removed_photo_ids": remove_ids,
                "cleared_check_ids": clear_check_ids,
            }
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            print("Erro ao salvar stock.picking.picture:", error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Erro ao registrar as fotos no Odoo.") from error

    @staticmethod
    def save_batch_canhoto(client: OdooClient, batch_id: int, photo: str):
        if not photo:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma foto do canhoto foi enviada.",
            )

        image_base64 = photo.split(",", 1)[1] if "," in photo else photo
        if not image_base64:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="A foto do canhoto é inválida.",
            )

        try:
            batch = client.execute(
                "stock.picking.batch",
                "search_read",
                [("id", "=", batch_id)],
                fields=["id"],
                limit=1,
            )
            if not batch:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Batch não encontrado.",
                )

            client.execute(
                "stock.picking.batch",
                "write",
                [batch_id],
                {"foto_canhoto_assinado": image_base64},
            )
            return {
                "success": True,
                "batch_id": batch_id,
                "message": "Foto do canhoto registrada com sucesso.",
            }
        except HTTPException:
            raise
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Erro ao registrar a foto do canhoto no Odoo.",
            ) from error

    @staticmethod
    def confirm_batch(client: OdooClient, batch_id: int):
        try:
            batch = client.execute(
                "stock.picking.batch",
                "search_read",
                [("id", "=", batch_id)],
                fields=["id"],
                limit=1,
            )
            if not batch:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Batch não encontrado.",
                )

            client.execute("stock.picking.batch", "action_done", [batch_id])
            return {
                "success": True,
                "batch_id": batch_id,
                "message": "Batch confirmado com sucesso.",
            }
        except HTTPException:
            raise
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Erro ao confirmar o batch no Odoo.",
            ) from error


    @staticmethod
    def list_inventory_locations(client: OdooClient, picking_id):
        """
        Retorna os locais disponíveis para seleção manual.

        São considerados locais ativos utilizados na movimentação
        de estoque, incluindo locais internos e de trânsito.
        """

        picking_type_records = client.execute(
            "stock.picking",
            "search_read",
            [("id", "=", picking_id)],
            fields=["picking_type_id"],
            limit=1,
        )
        picking_type = (
            picking_type_records[0].get("picking_type_id")
            if picking_type_records
            else None
        )
        picking_type_id = (
            picking_type[0]
            if isinstance(picking_type, (list, tuple))
            else picking_type
        )
        centro_distruibuicao = 5963 if picking_type_id in [137, 138] else 11

        try:
            locations = client.execute("stock.location","search_read", [
                    ("active", "=", True),
                    ("usage", "in", ["internal", "transit"]),
                    ("location_id", "=", centro_distruibuicao)
            ],
            fields=[
                "id",
                "name",
                "complete_name",
                "barcode",
            ],
            order="complete_name asc, id asc",
            )

            return [
                {
                    "id": location["id"],
                    "name": (
                        location.get("complete_name")
                        or location.get("name")
                        or "Local sem nome"
                    ),
                    "barcode": location.get("barcode") or None,
                }
                for location in locations
            ]

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar os locais disponíveis.",
            ) from error


    @staticmethod
    def set_destination_location(client: OdooClient, picking_id: int, location_id: int):
        """
        Define manualmente o local de destino conforme a etapa do picking.

        O Recebimento Qualidade (137) grava o local nos movimentos da
        etapa seguinte (138). A etapa 139 grava o local nos
        próprios movimentos do picking.
        """

        try:
            updated_moves = []
            # Valida se o local escolhido existe no Odoo
            location_records = client.execute("stock.location", "search_read", [("id", "=", location_id)], fields=["id", "name", "complete_name"], limit=1)

            if not location_records:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Local selecionado não foi encontrado.")

            location = location_records[0]

            # Verifica qual o tipo de operação do picking
            picking_type_records = client.execute("stock.picking", "search_read", [("id", "=", picking_id)], fields=["picking_type_id"], limit=1)
            
            if not picking_type_records:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Picking não encontrado.")
            
            picking_type_id = picking_type_records[0].get("picking_type_id")[0] if picking_type_records[0].get("picking_type_id") else None

            if picking_type_id == 137:
                # Se for Recebimento Qualidade (137), atualiza o local nos movimentos da etapa Estoque Transitório (138) - E uma ação automatizada valida automaticamente o estoque transitório.
                moves = client.execute("stock.move", "search_read", [("picking_id", "=", picking_id)], fields=["id", "move_dest_ids"])

                if not moves:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Movimentação não encontrada para este recebimento.")

                destination_move_ids = []

                for move in moves:
                    for destination_id in move.get("move_dest_ids") or []:
                        destination_move_ids.append(destination_id)

                destination_move_ids = list(dict.fromkeys(destination_move_ids))

                if not destination_move_ids:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nenhum movimento de destino encontrado para este recebimento.")

                client.execute("stock.move", "write", destination_move_ids, {"location_dest_id": location_id})

                # Verifica se a alteracao foi realizada com sucesso
                updated_moves = client.execute("stock.move", "read", destination_move_ids, fields=["id", "location_dest_id"])

            elif picking_type_id == 139:
                # A etapa 139 atualiza as próprias linhas de movimento.
                move_lines = client.execute(
                    "stock.move.line",
                    "search_read",
                    [("picking_id", "=", picking_id)],
                    fields=["id"],
                )

                if not move_lines:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Movimentação não encontrada para este recebimento.")

                target_move_ids = list(
                    dict.fromkeys(move_line["id"] for move_line in move_lines)
                )

                print("Target Move IDs:", target_move_ids)
                print("Location ID:", location_id)

                client.execute(
                    "stock.move.line",
                    "write",
                    target_move_ids,
                    {"location_dest_id": location_id},
                )

                # Verifica se a alteração foi realizada com sucesso
                updated_moves = client.execute(
                    "stock.move.line",
                    "read",
                    target_move_ids,
                    fields=["id", "location_dest_id"],
                )

                print("Updated Moves:", updated_moves)

            local = None

            for move in updated_moves:
                location_dest = move.get("location_dest_id")

                if location_dest:
                    if isinstance(location_dest, (list, tuple)):
                        local = (location_dest[1] if len(location_dest) > 1 else str(location_dest[0])
                        )
                    else:
                        local = str(location_dest)

                    break

            return {
                "success": True,
                "picking_id": picking_id,
                "location_id": location_id,
                "picking_type_id": picking_type_id,
                "local": local,
            }

        except HTTPException:
            raise

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível definir o local do recebimento.") from error


    @staticmethod
    def preencher_local_destino(client, picking_id, barcode):
        """
        Se for Recebimento Qualidade (137):
        Define o local da movimentação da etapa 138 a partir do código
        lido na etapa 137.
        Fluxo:

        stock.move da etapa 137
            -> move_dest_ids
                -> stock.move da etapa 138
                    -> location_dest_id
        Se for Conferencia para Expedição (139):
        Define o local de destino da propria etapa de conferência (139) a partir do código lido na etapa 139.
        """
        try:
            updated_move_ids = []
            updated_move_model = None

            location_records = client.execute("stock.location", "search_read", [("barcode", "=", barcode)], fields=["id", "name", "name"], limit=1)
            if not location_records:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Local selecionado não foi encontrado.")

            location_id = location_records[0].get("id")

            picking_type_records = client.execute("stock.picking", "search_read", [("id", "=", picking_id)], fields=["picking_type_id"], limit=1)

            if not picking_type_records:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Picking não encontrado.")

            picking_type_id = picking_type_records[0].get("picking_type_id")[0] if picking_type_records[0].get("picking_type_id") else None

            if picking_type_id == 137:
                moves = client.execute("stock.move", "search_read", [("picking_id", "=", picking_id)], fields=["id", "move_dest_ids"])

                if not moves:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Movimentação não encontrada para este recebimento.")

                destination_move_ids = []

                for move in moves:
                    for destination_id in move.get("move_dest_ids") or []:
                        destination_move_ids.append(destination_id)

                destination_move_ids = list(dict.fromkeys(destination_move_ids))

                if not destination_move_ids:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nenhum movimento de destino encontrado para este recebimento.")

                client.execute("stock.move", "write", destination_move_ids, {"location_dest_id": location_id})

                updated_move_ids = destination_move_ids
                updated_move_model = "stock.move"

            elif picking_type_id == 139:
                move_lines = client.execute(
                    "stock.move.line",
                    "search_read",
                    [("picking_id", "=", picking_id)],
                    fields=["id"],
                )

                if not move_lines:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Movimentação não encontrada para este recebimento.")

                target_move_ids = list(
                    dict.fromkeys(move_line["id"] for move_line in move_lines)
                )

                client.execute(
                    "stock.move.line",
                    "write",
                    target_move_ids,
                    {"location_dest_id": location_id},
                )

                updated_move_ids = target_move_ids
                updated_move_model = "stock.move.line"

            else:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        f"A etapa {picking_type_id} não possui uma regra "
                        "de destino configurada."
                    ),
                )

            updated_moves = client.execute(
                updated_move_model,
                "read",
                updated_move_ids,
                fields=["id", "location_dest_id"],
            )
            local = None
            for move in updated_moves:
                location_dest = move.get("location_dest_id")
                if location_dest:
                    if isinstance(location_dest, list):
                        local = location_dest[1] if len(location_dest) > 1 else str(location_dest[0])
                    else:
                        local = str(location_dest)
                    break

            return {
                "success": True,
                "picking_id": picking_id,
                "barcode": barcode,
                "local": local,
            }

        except HTTPException:
            raise

        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível preencher o local de destino do recebimento.") from error

    ####################################
    #  CHAT DO RECEBIMENTO
    ####################################
    @staticmethod
    def list_chat_messages(client: OdooClient, picking_id: int):
        """
        Retorna o histórico de mensagens do Chatter do picking.
        """
        try:
            picking = client.execute("stock.picking", "search_read", [("id", "=", picking_id)], fields=["message_ids"], limit=1)
            if not picking:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Picking não encontrado.")
            message_ids = picking[0].get("message_ids") or []
            if not message_ids:
                return []
            messages = client.execute("mail.message", "search_read", [("id", "in", message_ids)], fields=["id", "body", "author_id", "date"], order="date asc, id asc")
            result = []
            for message in messages:
                body = message.get("body") or ""
                # O Chatter normalmente armazena o body como HTML.
                # Converte para texto simples para exibição no chat.
                body = re.sub(r"<[^>]+>", "", body)
                body = unescape(body).strip()
                if not body:
                    continue
                author = message.get("author_id")
                result.append({
                    "id": message["id"],
                    "text": body,
                    "author": author[1] if isinstance(author, (list, tuple)) and len(author) > 1 else "Sistema",
                    "date": message.get("date"),
                })
            return result
        except HTTPException:
            raise
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível consultar o histórico do chat.") from error

    @staticmethod
    def post_chat_message(client: OdooClient, picking_id: int, message: str,):
        """
        Publica uma mensagem no Chatter do picking.
        """
        message = (message or "").strip()
        if not message:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="A mensagem não pode estar vazia.")
        try:
            picking = client.execute("stock.picking", "search_read", [("id", "=", picking_id)], fields=["id"], limit=1)
            if not picking:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Picking não encontrado.")
            client.execute("stock.picking", "message_post", [picking_id], body=message, message_type="comment", subtype_xmlid="mail.mt_comment")
            # Depois de gravar, consulta novamente o Chatter
            # para devolver o histórico atualizado ao frontend.
            messages = InventoryService.list_chat_messages(client, picking_id,)
            return {
                "success": True,
                "picking_id": picking_id,
                "messages": messages,
            }
        except HTTPException:
            raise
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível registrar a mensagem no Chatter.") from error


    @staticmethod
    def list_active_responsible_users(client: OdooClient):
        """
        Retorna todos os usuários ativos do Odoo.

        Inicialmente não existe nenhum filtro adicional.
        Futuramente podemos restringir os usuários de acordo
        com algum grupo, função ou condição específica.
        """

        return client.execute(
            "res.users",
            "search_read",
            [("active", "=", True)],
            fields=[
                "id",
                "name",
            ],
            order="name asc, id asc",
        )


    @staticmethod
    def set_picking_responsible(
        client: OdooClient,
        picking_id: int,
        user_id: int,
    ):
        """
        Define o responsável pela separação no picking.

        O campo stock.picking.user_id é um Many2One
        relacionado ao modelo res.users.
        """

        users = client.execute(
            "res.users",
            "search_read",
            [
                ("id", "=", user_id),
                ("active", "=", True),
            ],
            fields=[
                "id",
                "name",
            ],
            limit=1,
        )

        if not users:
            raise ValueError(
                "O usuário selecionado não existe ou está inativo."
            )

        result = client.execute(
            "stock.picking",
            "write",
            [picking_id],
            {
                "user_id": user_id,
            },
        )

        if not result:
            raise ValueError(
                "Não foi possível definir o responsável pelo picking."
            )

        return {
            "success": True,
            "picking_id": picking_id,
            "user_id": user_id,
            "user_name": users[0]["name"],
        }

    def action_replicar_peso(client, data):
        try:
            wizard_replicar_peso_id = client.execute("stock.picking.peso.wizard", "create", [{
                'picking_id': data.get("picking_id"),
                'peso': data.get("peso"),
                }])
            result = client.execute("stock.picking.peso.wizard", "update_items", wizard_replicar_peso_id)
        except Exception as error:
            print(error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Não foi possível replicar o peso no Odoo")) from error

    def action_conferir_separacao(client, data):
        try:
            picking_id = data.get("picking_id")
            # Forma de executar uma ação no servidor do Odoo via XML-RPC:
            result = client.execute("ir.actions.server", "run", [2238], context = {
                                                                    "active_model": "stock.picking",
                                                                    "active_ids": [picking_id],
                                                                    "active_id": picking_id})
            return result
        except Exception as error:
            print(error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Não foi possível solicitar a conferencia de separação no Odoo")) from error

    def action_conferido_separacao(client, data):
        try:
            picking_id = data.get("picking_id")
            # Forma de executar uma ação no servidor do Odoo via XML-RPC:
            result = client.execute("ir.actions.server", "run", [1887], context = {
                                                                    "active_model": "stock.picking",
                                                                    "active_ids": [picking_id],
                                                                    "active_id": picking_id})
            return result
        except Exception as error:
            print(error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Não foi possível solicitar a conferencia de separação no Odoo")) from error

    def action_corrigir_peso_produto(client, data):
        try:
            picking_id = data.get("picking_id")
            # Chama o metodo que abre o wizard para corrigir o peso do produto no helpdesk do Odoo, e pega o contexto do wizard para criar o ticket no helpdesk.
            prepare_data = client.execute("stock.picking", "action_criar_ticket_helpdesk_peso", [picking_id])
            context = prepare_data["context"]

            ticket_id = client.execute("helpdesk.ticket", "create", [{
                "name": "Correção de Peso Produto",
                "team_id": context.get("default_team_id"),
                "picking_cpp_id": context.get("default_picking_cpp_id"),
                "peso_medido_cpp": context.get("default_peso_medido_cpp"),
                "produto_cpp_id": context.get("default_produto_cpp_id"),
                }])

            client.execute(
                "stock.picking",
                "write",
                [picking_id],
                {"tag_ids": [(4, 34)]},
            )

            return {
                "success": True,
                "ticket_id": ticket_id,
                "picking_id": picking_id,
            }
        except Exception as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(error))

    def action_missing_material_helpdesk(client, data):
        """Cria o ticket de falta de material no helpdesk do Odoo."""
        try:
            picking_id = data.get("picking_id")
            qtd_demanda = data.get("qtd_demanda_fms")
            qtd_separada = data.get("qtd_separada_fms")
            qtd_falta = data.get("qtd_falta_fms")
            disposicao = data.get("disposicao_falta_fms")

            allowed_dispositions = {
                "abrir_alerta_qualidade",
                "liberar_qtd_faltante",
                "solicitar_estoque",
            }

            if not picking_id:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Picking obrigatório.",
                )

            if disposicao not in allowed_dispositions:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Disposição da falta inválida.",
                )

            if not isinstance(qtd_demanda, (int, float)) or qtd_demanda < 0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Quantidade da demanda inválida.",
                )

            if not isinstance(qtd_separada, (int, float)) or qtd_separada < 0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Quantidade separada inválida.",
                )

            quantidade_calculada = max(0.0, float(qtd_demanda) - float(qtd_separada))
            if not isinstance(qtd_falta, (int, float)):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Quantidade faltante inválida.",
                )

            if abs(float(qtd_falta) - quantidade_calculada) > 0.0001:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Quantidade faltante inconsistente.",
                )

            ticket_id = client.execute("helpdesk.ticket", "create", [{
                "name": "Falta de Material",
                "team_id": 20,
                "picking_fms_id": picking_id,
                "qtd_demanda_fms": qtd_demanda,
                "qtd_separada_fms": qtd_separada,
                "qtd_falta_fms": qtd_falta,
                "disposicao_falta_fms": disposicao,
            }])

            if isinstance(ticket_id, (list, tuple)):
                ticket_id = ticket_id[0]

            return {
                "success": True,
                "ticket_id": ticket_id,
                "picking_id": picking_id,
            }

        except HTTPException:
            raise
        except Exception as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Não foi possível criar o ticket de falta de material: {error}",
            )

    def action_local_definido(client, data):
        try:
            picking_id = data.get("picking_id")
            # Forma de executar uma ação no servidor do Odoo via XML-RPC:
            result = client.execute("ir.actions.server", "run", [1870], context = {
                                                                    "active_model": "stock.picking",
                                                                    "active_ids": [picking_id],
                                                                    "active_id": picking_id})
            return result
        except Exception as error:
            print(error)
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=("Não foi possível solicitar a conferencia de separação no Odoo")) from error

    #  BENEFICIAMENTO
    #  Botão "Consulte Beneficiamento" (type=action, id 1891) no stock.picking.
    #  Reproduz o clique do cliente web: lê a ação e os valores padrão do
    #  formulário com o contexto do picking, sem criar registros no Odoo.
    BENEFICIAMENTO_ACTION_ID = 1891
    BENEFICIAMENTO_DISPLAY_TYPES = {
        "char", "text", "html", "boolean", "integer", "float",
        "monetary", "date", "datetime", "selection", "many2one",
    }

    @staticmethod
    def _parse_action_context(raw: Any) -> Dict[str, Any]:
        """O contexto da ação é gravado como texto Python; devolve {} se não for literal."""
        if isinstance(raw, dict):
            return dict(raw)
        if not raw or not isinstance(raw, str):
            return {}
        try:
            parsed = ast.literal_eval(raw)
        except (ValueError, SyntaxError):
            return {}
        return parsed if isinstance(parsed, dict) else {}

    @staticmethod
    def _format_field_value(info: Dict[str, Any], value: Any) -> Any:
        """Converte o valor padrão do Odoo em texto legível. Vazio vira None."""
        if value in (None, False, "", []):
            return None
        field_type = info.get("type")
        if field_type == "many2one":
            return value[1] if isinstance(value, (list, tuple)) and len(value) > 1 else None
        if field_type == "selection":
            return dict(info.get("selection") or []).get(value, str(value))
        if field_type == "boolean":
            return "Sim" if value else "Não"
        return str(value)

    @staticmethod
    def open_beneficiamento(client: OdooClient, picking_id: int) -> Dict[str, Any]:
        """Executa a ação 1891 sobre o picking e devolve os campos do formulário para o modal."""
        try:
            # O botão type="action" aponta para qualquer ação (ir.actions.actions),
            # inclusive de servidor. Descobre o tipo antes de executar.
            base_actions = client.execute(
                "ir.actions.actions",
                "read",
                [InventoryService.BENEFICIAMENTO_ACTION_ID],
                fields=["name", "type"],
            )
            if not base_actions:
                raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Ação de beneficiamento não encontrada no Odoo.")

            base_action = base_actions[0]
            action_name = base_action.get("name") or "Consulte Beneficiamento"
            action_type = base_action.get("type")
            action_context = {
                "active_model": "stock.picking",
                "active_ids": [picking_id],
                "active_id": picking_id,
            }

            if action_type == "ir.actions.server":
                # Igual ao botão no Odoo: executa a ação de servidor no contexto do picking.
                # Ela pode devolver uma ação de janela (dict) para abrir um formulário.
                result = client.execute(
                    "ir.actions.server",
                    "run",
                    [InventoryService.BENEFICIAMENTO_ACTION_ID],
                    context=action_context,
                )
                if not isinstance(result, dict) or not result.get("res_model"):
                    return {
                        "success": True,
                        "picking_id": picking_id,
                        "action_id": InventoryService.BENEFICIAMENTO_ACTION_ID,
                        "action_name": action_name,
                        "fields": [],
                        "message": "A ação foi executada no Odoo, mas não há formulário de beneficiamento para exibir.",
                    }
                action = result
            elif action_type == "ir.actions.act_window":
                actions = client.execute(
                    "ir.actions.act_window",
                    "read",
                    [InventoryService.BENEFICIAMENTO_ACTION_ID],
                    fields=["name", "res_model", "view_mode", "target", "context"],
                )
                action = actions[0] if actions else {}
            else:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Tipo de ação não suportado para beneficiamento: {action_type}.",
                )

            res_model = action.get("res_model")
            if not res_model:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="A ação de beneficiamento não possui formulário.")

            context = InventoryService._parse_action_context(action.get("context"))
            context.update({
                "active_model": "stock.picking",
                "active_ids": [picking_id],
                "active_id": picking_id,
            })

            fields_info = client.execute(res_model, "fields_get", attributes=["string", "type", "selection"], context=context)
            displayable = {
                name: info
                for name, info in fields_info.items()
                if info.get("type") in InventoryService.BENEFICIAMENTO_DISPLAY_TYPES
            }
            defaults = (
                client.execute(res_model, "default_get", list(displayable.keys()), context=context)
                if displayable else {}
            )
            # default_get não calcula campos "compute" (não armazenados). O cliente web
            # faz um onchange vazio ao abrir o formulário; repetimos isso sem gravar nada.
            # Alguns wizards sobrescrevem onchange com outra assinatura no servidor;
            # nesse caso mantemos os valores padrão em vez de falhar a consulta.
            if displayable:
                try:
                    onchange_spec = {name: "1" for name in displayable}
                    onchange_result = client.execute(res_model, "onchange", {}, [], onchange_spec, context=context)
                    computed = (onchange_result or {}).get("value") or {}
                    defaults = {**defaults, **{k: v for k, v in computed.items() if k in displayable}}
                except xmlrpc.client.Fault as onchange_error:
                    print(f"Onchange de {res_model} ignorado: {onchange_error.faultString[-200:]}")
        except HTTPException:
            raise
        except xmlrpc.client.Fault as error:
            match = re.search(r"(?:UserError|ValidationError): (.+)", str(error.faultString or ""))
            if match:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=match.group(1).strip()) from error
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível consultar o beneficiamento no Odoo.") from error
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível consultar o beneficiamento no Odoo.") from error

        fields: List[Dict[str, Any]] = []
        for name, info in displayable.items():
            value = InventoryService._format_field_value(info, defaults.get(name))
            if value is not None:
                fields.append({"name": name, "label": info.get("string") or name, "value": value})

        return {
            "success": True,
            "picking_id": picking_id,
            "action_id": InventoryService.BENEFICIAMENTO_ACTION_ID,
            "action_name": action_name,
            "fields": fields,
        }
