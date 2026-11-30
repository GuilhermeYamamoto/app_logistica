"""Serviço da etapa de beneficiamento.

Diferente das demais etapas do inventário, o beneficiamento não é um
``stock.picking``: os registros vêm do modelo ``beneficiamento`` do Odoo
(módulo ``indufix_custom``) e são organizados em um kanban pelo campo
``stage_id`` (``beneficiamento.stage``).

O serviço herda o ``InventoryService`` para reaproveitar os utilitários e
manter o mesmo contrato usado pelo router (``list_stage_records`` devolve
``{"picking_type_id", "records"}``), acrescentando as colunas do kanban.
"""

import xmlrpc.client
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, status

from app.core.auth import OdooClient
from app.services.inventory_service import InventoryService


class InventoryBeneficiamentoService(InventoryService):
    """Serviço responsável pela listagem do kanban de beneficiamento."""

    MODEL = "beneficiamento"

    ####################################
    #  ETAPAS DO KANBAN
    ####################################
    #
    #  Cada coluna corresponde a um registro de beneficiamento.stage.
    #  No Odoo o fluxo é:
    #    1 - Beneficiamento: aguardando o peso do material;
    #    2 - Montagem de Carga: o write de "peso" move o registro para cá;
    #    3 - Liberado Para Faturar: action_validate valida o picking de origem.
    #
    #  "tone" define a cor da coluna no frontend, seguindo a paleta
    #  dos dashboards das demais etapas.
    #
    ####################################
    KANBAN_STAGES: List[Dict[str, Any]] = [
        {"id": 1, "key": "beneficiamento", "name": "Beneficiamento", "tone": "pending"},
        {"id": 2, "key": "montagem-carga", "name": "Montagem de Carga", "tone": "progress"},
        {"id": 3, "key": "liberado-faturar", "name": "Liberado Para Faturar", "tone": "completed"},
    ]

    # Campos do modelo beneficiamento lidos para montar o card.
    FIELDS: List[str] = [
        "name",
        "stage_id",
        "state",
        "picking_origem_id",
        "produto_envio_id",
        "produto_retorno_id",
        "subcontratacao_id",
        "fornecedor_subcontratacao_id",
        "data_entrega_so",
        "qtd_demanda",
        "qtd_concluida",
        "unidade_medida_id",
        "lote_id",
        "batch_id",
        "volumes",
        "peso",
        "report_id",
        "divergencia_peso_picking",
    ]

    @staticmethod
    def get_kanban_stages() -> List[Dict[str, Any]]:
        """Retorna as colunas do kanban do beneficiamento."""
        return [dict(stage) for stage in InventoryBeneficiamentoService.KANBAN_STAGES]

    @staticmethod
    def _many2one(value: Any) -> Tuple[Optional[int], Optional[str]]:
        """Separa o (id, nome) de um many2one. Vazio vira (None, None)."""
        if isinstance(value, (list, tuple)) and value:
            return value[0], (value[1] if len(value) > 1 else None)
        return None, None

    @staticmethod
    def _number(value: Any) -> float:
        """Números do Odoo; False (campo vazio) vira 0."""
        if isinstance(value, bool) or value is None:
            return 0
        return value

    ####################################
    #  LISTAR OS REGISTROS DO KANBAN
    ####################################
    #
    #  Consulta os registros do modelo beneficiamento que estão em uma
    #  das etapas do kanban (stage_id 1, 2 ou 3), na mesma ordem do kanban
    #  do Odoo (data_entrega_so), e os devolve no formato simplificado
    #  usado pelas outras etapas, acrescido de "stageId" para o frontend
    #  posicionar cada card na coluna certa.
    #
    #  O picking_type_id é mantido apenas para preservar a assinatura
    #  do InventoryService; o beneficiamento não depende dele.
    #
    ####################################
    @staticmethod
    def list_stage_records(client: OdooClient, picking_type_id: int) -> Dict[str, Any]:
        stages = InventoryBeneficiamentoService.get_kanban_stages()
        stages_by_id = {stage["id"]: stage for stage in stages}

        try:
            beneficiamentos = client.execute(
                InventoryBeneficiamentoService.MODEL,
                "search_read",
                [("stage_id", "in", list(stages_by_id))],
                fields=InventoryBeneficiamentoService.FIELDS,
                order="data_entrega_so asc, id asc",
            )
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar os registros do beneficiamento.",
            ) from error

        many2one = InventoryBeneficiamentoService._many2one
        number = InventoryBeneficiamentoService._number

        records = []
        for beneficiamento in beneficiamentos:
            stage_id, stage_name = many2one(beneficiamento.get("stage_id"))
            stage = stages_by_id.get(stage_id)
            if stage is None:
                continue

            reference = beneficiamento.get("name") or f"BEN-{beneficiamento['id']}"
            picking_id, picking_name = many2one(beneficiamento.get("picking_origem_id"))
            supplier_id, supplier_name = many2one(beneficiamento.get("fornecedor_subcontratacao_id"))
            batch_id, batch_name = many2one(beneficiamento.get("batch_id"))
            report_id, report_name = many2one(beneficiamento.get("report_id"))

            records.append({
                "id": beneficiamento["id"],
                "reference": reference,
                "pv": reference,
                "stageId": stage["id"],
                "stageKey": stage["key"],
                "stageName": stage_name or stage["name"],
                "state": beneficiamento.get("state"),
                "picking_id": picking_id,
                "pickingName": picking_name,
                "productSend": many2one(beneficiamento.get("produto_envio_id"))[1],
                "productReturn": many2one(beneficiamento.get("produto_retorno_id"))[1],
                "treatment": many2one(beneficiamento.get("subcontratacao_id"))[1],
                "supplier_id": supplier_id,
                "supplier": supplier_name,
                # Mesma chave das outras etapas para a pesquisa por Fornecedor funcionar.
                "client": supplier_name,
                "deliveryDate": beneficiamento.get("data_entrega_so") or None,
                "expectedQuantity": number(beneficiamento.get("qtd_demanda")),
                "receivedQuantity": number(beneficiamento.get("qtd_concluida")),
                "uom": many2one(beneficiamento.get("unidade_medida_id"))[1] or "UN",
                "lot": many2one(beneficiamento.get("lote_id"))[1],
                "batch_id": batch_id,
                "batch_name": batch_name,
                "volumes": number(beneficiamento.get("volumes")),
                "weight": number(beneficiamento.get("peso")),
                "report_id": report_id,
                "report_name": report_name,
                "divergencia_peso_picking": bool(beneficiamento.get("divergencia_peso_picking")),
                # O kanban não tem conclusão: o registro só muda de coluna.
                "validated": False,
            })

        return {
            "picking_type_id": picking_type_id,
            "stages": stages,
            "records": records,
        }
