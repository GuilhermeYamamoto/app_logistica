"""Serviço da etapa de beneficiamento.

Diferente das demais etapas do inventário, o beneficiamento não é um
``stock.picking``: os registros vêm do modelo ``beneficiamento`` do Odoo
(módulo ``indufix_custom``) e são organizados em um kanban pelo campo
``stage_id`` (``beneficiamento.stage``).

O serviço herda o ``InventoryService`` para reaproveitar os utilitários e
manter o mesmo contrato usado pelo router (``list_stage_records`` devolve
``{"picking_type_id", "records"}``), acrescentando as colunas do kanban.
"""

import base64
import logging
import re
import xmlrpc.client
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, status

from app.config import settings
from app.core.auth import OdooClient
from app.services.inventory_service import InventoryService

logger = logging.getLogger(__name__)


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

    # Marcador do stock.picking "correção de peso solicitada" (o mesmo da separação).
    WEIGHT_CORRECTION_TAG_ID = 34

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
        "invoice_id",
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

            # A correção de peso é marcada no picking de origem (marcador 34),
            # igual à separação.
            picking_ids = list({
                beneficiamento["picking_origem_id"][0]
                for beneficiamento in beneficiamentos
                if beneficiamento.get("picking_origem_id")
            })
            # O pedido de venda do picking de origem decide se a aba Follow-Up
            # abre o follow-up do pedido ou o chatter do picking (base.js).
            correction_picking_ids = set()
            sale_order_by_picking: Dict[int, Any] = {}
            if picking_ids:
                pickings = client.execute("stock.picking", "read", picking_ids, fields=["tag_ids", "pedido_venda_id"])
                correction_picking_ids = {
                    picking["id"]
                    for picking in pickings
                    if InventoryBeneficiamentoService.WEIGHT_CORRECTION_TAG_ID in (picking.get("tag_ids") or [])
                }
                sale_order_by_picking = {picking["id"]: picking.get("pedido_venda_id") for picking in pickings}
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
                # "product" é exibido no cabeçalho do modal de alerta de qualidade do base.js.
                "product": many2one(beneficiamento.get("produto_envio_id"))[1],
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
                "correctionRequested": picking_id in correction_picking_ids,
                "saleOrderId": many2one(sale_order_by_picking.get(picking_id))[0],
                "saleOrderName": many2one(sale_order_by_picking.get(picking_id))[1],
                "invoiceId": many2one(beneficiamento.get("invoice_id"))[0],
                "invoiceName": many2one(beneficiamento.get("invoice_id"))[1],
                "odooUrl": InventoryBeneficiamentoService.odoo_record_url(beneficiamento["id"]),
                "invoiceUrl": None,
                # O kanban não tem conclusão: o registro só muda de coluna.
                "validated": False,
            })

        # Rascunho da fatura (account.move) de quem já está Liberado Para Faturar,
        # ligado ao picking pelo campo ref.
        released = [record for record in records if record["stageId"] == InventoryBeneficiamentoService.RELEASED_STAGE_ID]
        if released:
            invoices = InventoryBeneficiamentoService._find_invoices_by_ref(
                client,
                [ref for record in released for ref in (record["pickingName"], record["report_name"])],
            )
            for record in released:
                invoice = invoices.get(record["pickingName"]) or invoices.get(record["report_name"])
                if invoice:
                    record["invoiceId"], record["invoiceName"] = invoice
                    record["invoiceUrl"] = InventoryBeneficiamentoService.invoice_url(invoice[0])

        return {
            "picking_type_id": picking_type_id,
            "stages": stages,
            "records": records,
        }

    ####################################
    #  ERROS DO ODOO
    ####################################
    #
    #  No /xmlrpc/2 o Odoo devolve UserError/ValidationError como
    #  Fault(faultCode=2, faultString=<mensagem>) e AccessError como
    #  faultCode=4. Essas mensagens (ex.: "Necessário informar o peso do
    #  item") vão para o usuário. Qualquer outra falha chega com o
    #  traceback: ele é registrado no log e o usuário recebe a mensagem
    #  padrão com a última linha do erro, para facilitar o diagnóstico.
    #
    ####################################
    RPC_FAULT_CODE_WARNING = 2       # UserError / ValidationError
    RPC_FAULT_CODE_ACCESS_ERROR = 4  # AccessError

    @staticmethod
    def _odoo_error(error: xmlrpc.client.Fault, default_message: str) -> HTTPException:
        fault_string = str(error.faultString or "").strip()

        if error.faultCode == InventoryBeneficiamentoService.RPC_FAULT_CODE_WARNING and fault_string:
            return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=fault_string)

        if error.faultCode == InventoryBeneficiamentoService.RPC_FAULT_CODE_ACCESS_ERROR and fault_string:
            return HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=fault_string)

        # Formato antigo/alternativo, com o tipo do erro no texto.
        match = re.search(r"(?:UserError|ValidationError): (.+)", fault_string)
        if match:
            return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=match.group(1).strip())

        logger.error("%s Erro do Odoo:\n%s", default_message, fault_string)
        last_line = next((line.strip() for line in reversed(fault_string.splitlines()) if line.strip()), "")
        detail = f"{default_message} ({last_line[:200]})" if last_line else default_message
        return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=detail)

    @staticmethod
    def _execute_action(client: OdooClient, model: str, method: str, ids: List[int], default_message: str) -> None:
        """
        Executa um botão do Odoo. Métodos que não retornam nada (None) geram o
        erro "cannot marshal None" no XML-RPC mesmo tendo executado; nesse caso
        a operação é considerada concluída.
        """
        try:
            client.execute(model, method, ids)
        except xmlrpc.client.Fault as error:
            if "cannot marshal" in str(error.faultString or ""):
                return
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

    @staticmethod
    def _read_batch(client: OdooClient, beneficiamento_id: int) -> Tuple[Optional[int], Optional[str]]:
        """Lê o batch (lote) gravado no beneficiamento após a criação."""
        rows = client.execute(
            InventoryBeneficiamentoService.MODEL,
            "read",
            [beneficiamento_id],
            fields=["batch_id"],
        )
        return InventoryBeneficiamentoService._many2one(rows[0].get("batch_id") if rows else None)

    ####################################
    #  CRIAR LOTE
    ####################################
    #
    #  Botão "Criar Lote" do formulário do beneficiamento: executa
    #  beneficiamento.action_create_batch no registro. O Odoo valida o peso
    #  (check_peso_picking), cria o stock.picking.batch (tipo 126) com o
    #  picking de origem, confirma o batch e grava o batch_id no registro.
    #
    ####################################
    @staticmethod
    def create_batch(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        default_message = "Não foi possível criar o lote no Odoo."
        InventoryBeneficiamentoService._execute_action(
            client,
            InventoryBeneficiamentoService.MODEL,
            "action_create_batch",
            [beneficiamento_id],
            default_message,
        )

        try:
            batch_id, batch_name = InventoryBeneficiamentoService._read_batch(client, beneficiamento_id)
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        if not batch_id:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não gravou o lote no beneficiamento.")

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "batch_id": batch_id,
            "batch_name": batch_name,
        }

    ####################################
    #  MODAIS FORNECEDOR + ITENS — OPÇÕES
    ####################################
    #
    #  Os wizards "Misturar Material" (batch.wizard) e "Gerar Relatório"
    #  (beneficiamento.wizard) herdam o mesmo BaseBeneficiamentoWizard: os
    #  fornecedores são os que têm beneficiamentos na Montagem de Carga
    #  (stage_id 2) e os itens são os beneficiamentos desse estágio ainda
    #  sem relatório (report_id vazio), filtrados pelo fornecedor escolhido.
    #
    #  No relatório só entram itens com lote (batch_id): sem ele o wizard
    #  do Odoo recusa com "Antes de gerar o relatório, é necessário criar
    #  um lote".
    #
    #  O beneficiamento aberto também entra na lista (marcado como
    #  "current"), para já vir selecionado quando tiver fornecedor.
    #
    ####################################
    MIX_STAGE_ID = 2
    MIX_FIELDS = [
        "name",
        "stage_id",
        "fornecedor_subcontratacao_id",
        "picking_origem_id",
        "produto_envio_id",
        "peso",
        "volumes",
        "batch_id",
        "report_id",
    ]

    @staticmethod
    def list_mix_options(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        """
        Opções do modal "Misturar Material". Só entram beneficiamentos do mesmo
        fornecedor e do mesmo tratamento do picking aberto que já têm peso; o
        picking aberto vem sempre em primeiro (e marcado no app).

        "pending_weight" lista os do mesmo fornecedor e tratamento ainda sem
        peso: o app mostra o aviso quando só o picking aberto está na lista.
        """
        cls = InventoryBeneficiamentoService
        record = cls._read_one(
            client,
            beneficiamento_id,
            ["fornecedor_subcontratacao_id", "subcontratacao_id"],
            "Não foi possível consultar os itens do beneficiamento.",
        )
        supplier_id = cls._many2one(record.get("fornecedor_subcontratacao_id"))[0]
        treatment_id = cls._many2one(record.get("subcontratacao_id"))[0]

        if supplier_id and treatment_id:
            same_group = [
                ("fornecedor_subcontratacao_id", "=", supplier_id),
                ("subcontratacao_id", "=", treatment_id),
                ("peso", ">", 0),
            ]
        else:
            # Sem fornecedor ou tratamento não há com quem misturar: só o picking aberto.
            same_group = [("id", "=", beneficiamento_id)]

        options = cls._list_selection_options(
            client,
            beneficiamento_id,
            require_batch=False,
            extra_domain=same_group,
            current_first=True,
        )
        options["pending_weight"] = cls._list_pending_weight(client, supplier_id, treatment_id)
        return options

    @staticmethod
    def _list_pending_weight(client: OdooClient, supplier_id: Optional[int], treatment_id: Optional[int]) -> List[Dict[str, Any]]:
        """Beneficiamentos do mesmo fornecedor e tratamento ainda sem peso."""
        cls = InventoryBeneficiamentoService
        default_message = "Não foi possível consultar os pickings sem peso."

        if not supplier_id or not treatment_id:
            return []

        try:
            pending = client.execute(
                cls.MODEL,
                "search_read",
                [
                    ("fornecedor_subcontratacao_id", "=", supplier_id),
                    ("subcontratacao_id", "=", treatment_id),
                    ("stage_id", "in", [stage["id"] for stage in cls.KANBAN_STAGES if stage["id"] != cls.RELEASED_STAGE_ID]),
                    ("report_id", "=", False),
                    ("peso", "=", 0),
                ],
                fields=["name", "picking_origem_id"],
                order="name asc, id asc",
            )
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        return [
            {
                "id": item["id"],
                "reference": item.get("name") or f"BEN-{item['id']}",
                "pickingName": cls._many2one(item.get("picking_origem_id"))[1],
            }
            for item in pending
        ]

    @staticmethod
    def list_report_options(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        """Opções do modal "Gerar Relatório" (apenas itens com lote)."""
        return InventoryBeneficiamentoService._list_selection_options(client, beneficiamento_id, require_batch=True)

    @staticmethod
    def _list_selection_options(
        client: OdooClient,
        beneficiamento_id: int,
        require_batch: bool,
        extra_domain: Optional[List[Tuple[str, str, Any]]] = None,
        current_first: bool = False,
    ) -> Dict[str, Any]:
        domain = [
            ("stage_id", "=", InventoryBeneficiamentoService.MIX_STAGE_ID),
            ("report_id", "=", False),
        ]
        if require_batch:
            domain.append(("batch_id", "!=", False))
        if extra_domain:
            domain.extend(extra_domain)

        try:
            candidates = client.execute(
                InventoryBeneficiamentoService.MODEL,
                "search_read",
                domain,
                fields=InventoryBeneficiamentoService.MIX_FIELDS,
                order="name asc, id asc",
            )
            if not any(candidate["id"] == beneficiamento_id for candidate in candidates):
                current = client.execute(
                    InventoryBeneficiamentoService.MODEL,
                    "read",
                    [beneficiamento_id],
                    fields=InventoryBeneficiamentoService.MIX_FIELDS,
                )
                # No relatório, o picking aberto só entra se puder ser incluído.
                if not require_batch or (current and current[0].get("batch_id") and not current[0].get("report_id")):
                    candidates += current
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar os itens do beneficiamento.",
            ) from error

        many2one = InventoryBeneficiamentoService._many2one
        number = InventoryBeneficiamentoService._number

        suppliers: Dict[int, Dict[str, Any]] = {}
        items = []
        current_supplier_id = None
        for candidate in candidates:
            supplier_id, supplier_name = many2one(candidate.get("fornecedor_subcontratacao_id"))
            is_current = candidate["id"] == beneficiamento_id
            if is_current:
                current_supplier_id = supplier_id

            if supplier_id:
                supplier = suppliers.setdefault(supplier_id, {"id": supplier_id, "name": supplier_name, "itemCount": 0})
                supplier["itemCount"] += 1

            items.append({
                "id": candidate["id"],
                "reference": candidate.get("name") or f"BEN-{candidate['id']}",
                "current": is_current,
                "supplier_id": supplier_id,
                "pickingName": many2one(candidate.get("picking_origem_id"))[1],
                "productSend": many2one(candidate.get("produto_envio_id"))[1],
                "weight": number(candidate.get("peso")),
                "volumes": number(candidate.get("volumes")),
                "batch_name": many2one(candidate.get("batch_id"))[1],
            })

        if current_first:
            # O picking aberto sempre no topo da lista (sort estável mantém o resto).
            items.sort(key=lambda item: not item["current"])

        return {
            "beneficiamento_id": beneficiamento_id,
            "current_supplier_id": current_supplier_id,
            "suppliers": sorted(suppliers.values(), key=lambda supplier: (supplier["name"] or "").lower()),
            "items": items,
        }

    ####################################
    #  MISTURAR MATERIAL — CRIAR LOTE MISTURADO
    ####################################
    #
    #  Igual ao botão "Criar Lote" do wizard batch.wizard: cria o wizard com
    #  o fornecedor e os beneficiamentos escolhidos e executa
    #  action_create_batch, que cria um único stock.picking.batch com os
    #  pickings de origem de todos os itens e grava o batch_id em cada um.
    #
    #  O método do modelo beneficiamento não serve aqui: ele valida o peso
    #  com self.peso e só funciona para um registro por vez.
    #
    ####################################
    MIX_WIZARD_MODEL = "batch.wizard"
    REPORT_WIZARD_MODEL = "beneficiamento.wizard"

    @staticmethod
    def _run_supplier_wizard(
        client: OdooClient,
        wizard_model: str,
        method: str,
        supplier_id: int,
        beneficiamento_ids: List[int],
        default_message: str,
    ) -> None:
        """
        Cria o wizard (fornecedor + beneficiamentos) e executa o botão dele,
        como o usuário faz no Odoo.
        """
        try:
            # Mesmo domínio dos wizards no Odoo: todos os itens precisam ser do fornecedor escolhido.
            matching_count = client.execute(
                InventoryBeneficiamentoService.MODEL,
                "search_count",
                [
                    ("id", "in", beneficiamento_ids),
                    ("fornecedor_subcontratacao_id", "=", supplier_id),
                ],
            )
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        if matching_count != len(beneficiamento_ids):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Todos os itens selecionados precisam ser do fornecedor escolhido.",
            )

        try:
            wizard_id = client.execute(
                wizard_model,
                "create",
                [{
                    "fornecedor_subcontratacao_id": supplier_id,
                    "beneficiamento_ids": [(6, 0, beneficiamento_ids)],
                }],
            )
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        if isinstance(wizard_id, (list, tuple)):
            wizard_id = wizard_id[0] if wizard_id else None
        if not wizard_id:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não conseguiu abrir o wizard do beneficiamento.")

        InventoryBeneficiamentoService._execute_action(client, wizard_model, method, [wizard_id], default_message)

    @staticmethod
    def mix_material(client: OdooClient, supplier_id: int, beneficiamento_ids: List[int]) -> Dict[str, Any]:
        default_message = "Não foi possível misturar o material no Odoo."

        InventoryBeneficiamentoService._run_supplier_wizard(
            client,
            InventoryBeneficiamentoService.MIX_WIZARD_MODEL,
            "action_create_batch",
            supplier_id,
            beneficiamento_ids,
            default_message,
        )

        try:
            batch_id, batch_name = InventoryBeneficiamentoService._read_batch(client, beneficiamento_ids[0])
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        return {
            "success": True,
            "supplier_id": supplier_id,
            "beneficiamento_ids": beneficiamento_ids,
            "batch_id": batch_id,
            "batch_name": batch_name,
        }

    ####################################
    #  GERAR RELATÓRIO
    ####################################
    #
    #  Botão "Gerar Relatório" do formulário: abre o beneficiamento.wizard
    #  com o fornecedor e os itens e executa
    #  action_gerar_subcontratado_consolidado. O Odoo valida peso, lote,
    #  fornecedor da PO e preço do serviço, cria o subcontratado.consolidado
    #  (REL-SUBCON/ano/sequência) com uma linha por item, marca o picking
    #  para gerar a NF e grava o report_id em cada beneficiamento.
    #
    ####################################
    @staticmethod
    def generate_report(client: OdooClient, supplier_id: int, beneficiamento_ids: List[int]) -> Dict[str, Any]:
        default_message = "Não foi possível gerar o relatório no Odoo."

        InventoryBeneficiamentoService._run_supplier_wizard(
            client,
            InventoryBeneficiamentoService.REPORT_WIZARD_MODEL,
            "action_gerar_subcontratado_consolidado",
            supplier_id,
            beneficiamento_ids,
            default_message,
        )

        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_ids[0], ["report_id"], default_message)
        report_id, report_name = InventoryBeneficiamentoService._many2one(record.get("report_id"))
        if not report_id:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não gravou o relatório no beneficiamento.")

        return {
            "success": True,
            "supplier_id": supplier_id,
            "beneficiamento_ids": beneficiamento_ids,
            "report_id": report_id,
            "report_name": report_name,
        }

    ####################################
    #  CONCLUIR (VALIDAR)
    ####################################
    #
    #  Botão "Validar" do formulário (visível na Montagem de Carga com
    #  relatório gerado): beneficiamento.action_validate valida o peso,
    #  atualiza peso/volumes/quantidade no picking de origem, ajusta o
    #  preço da PO de subcontratação, valida o picking e move o registro
    #  para "Liberado Para Faturar" (stage_id 3).
    #
    ####################################
    RELEASED_STAGE_ID = 3

    @staticmethod
    def conclude(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        default_message = "Não foi possível concluir o beneficiamento no Odoo."

        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_id, ["stage_id", "report_id"], default_message)
        stage_id = InventoryBeneficiamentoService._many2one(record.get("stage_id"))[0]
        if stage_id != InventoryBeneficiamentoService.MIX_STAGE_ID or not record.get("report_id"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Só é possível concluir na Montagem de Carga, depois de gerar o relatório.",
            )

        InventoryBeneficiamentoService._execute_action(
            client,
            InventoryBeneficiamentoService.MODEL,
            "action_validate",
            [beneficiamento_id],
            default_message,
        )

        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_id, ["stage_id"], default_message)
        stage_id, stage_name = InventoryBeneficiamentoService._many2one(record.get("stage_id"))

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "stage_id": stage_id,
            "stage_name": stage_name,
            "released": stage_id == InventoryBeneficiamentoService.RELEASED_STAGE_ID,
        }

    ####################################
    #  LER / GRAVAR UM BENEFICIAMENTO
    ####################################
    @staticmethod
    def _read_one(client: OdooClient, beneficiamento_id: int, fields: List[str], default_message: str) -> Dict[str, Any]:
        try:
            rows = client.execute(InventoryBeneficiamentoService.MODEL, "read", [beneficiamento_id], fields=fields)
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error
        if not rows:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Beneficiamento não encontrado.")
        return rows[0]

    @staticmethod
    def _write(client: OdooClient, beneficiamento_id: int, vals: Dict[str, Any], default_message: str) -> None:
        try:
            client.execute(InventoryBeneficiamentoService.MODEL, "write", [beneficiamento_id], vals)
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

    ####################################
    #  CAMPOS EDITÁVEIS (peso, volumes, quantidade concluída)
    ####################################
    #
    #  Só podem mudar enquanto não há relatório e o registro não foi
    #  concluído: depois disso os valores já foram usados no relatório
    #  (subcontratado.consolidado) e na validação do picking.
    #
    ####################################
    @staticmethod
    def _ensure_editable(record: Dict[str, Any], message: str) -> None:
        stage_id = InventoryBeneficiamentoService._many2one(record.get("stage_id"))[0]
        if stage_id == InventoryBeneficiamentoService.RELEASED_STAGE_ID or record.get("report_id"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=message,
            )

    ####################################
    #  ADICIONAR PESO
    ####################################
    #
    #  Grava o peso (e a quantidade concluída) no beneficiamento. O write
    #  do Odoo move o registro para "Montagem de Carga" (stage_id 2) e
    #  replica o peso na move line do picking de origem.
    #
    #  No formulário do Odoo, alterar o peso dispara o onchange
    #  _selecionar_fornecedor_subcontratacao, que preenche o fornecedor
    #  com o do último envio concluído do mesmo tratamento. Onchanges não
    #  rodam via XML-RPC, então a mesma regra é aplicada aqui.
    #
    ####################################
    @staticmethod
    def _suggest_supplier(client: OdooClient, treatment_id: Optional[int]) -> Tuple[Optional[int], Optional[str]]:
        if not treatment_id:
            return None, None
        last_sent = client.execute(
            InventoryBeneficiamentoService.MODEL,
            "search_read",
            [
                ("subcontratacao_id", "=", treatment_id),
                ("picking_origem_id.state", "=", "done"),
            ],
            fields=["fornecedor_subcontratacao_id"],
            order="create_date desc",
            limit=1,
        )
        return InventoryBeneficiamentoService._many2one(
            last_sent[0].get("fornecedor_subcontratacao_id") if last_sent else None
        )

    @staticmethod
    def add_weight(client: OdooClient, beneficiamento_id: int, weight: float, done_quantity: Optional[float]) -> Dict[str, Any]:
        default_message = "Não foi possível gravar o peso no Odoo."

        record = InventoryBeneficiamentoService._read_one(
            client,
            beneficiamento_id,
            ["fornecedor_subcontratacao_id", "subcontratacao_id", "stage_id", "report_id"],
            default_message,
        )
        # Gravar "peso" move o registro para a Montagem de Carga no Odoo:
        # depois do relatório isso desfaria o estágio.
        InventoryBeneficiamentoService._ensure_editable(record, "O peso não pode ser alterado depois de gerar o relatório.")

        vals: Dict[str, Any] = {"peso": weight}
        if done_quantity is not None:
            vals["qtd_concluida"] = done_quantity

        supplier_id, supplier_name = InventoryBeneficiamentoService._many2one(record.get("fornecedor_subcontratacao_id"))
        supplier_suggested = False
        if not supplier_id:
            try:
                treatment_id = InventoryBeneficiamentoService._many2one(record.get("subcontratacao_id"))[0]
                supplier_id, supplier_name = InventoryBeneficiamentoService._suggest_supplier(client, treatment_id)
            except (OSError, xmlrpc.client.Error) as error:
                raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error
            if supplier_id:
                vals["fornecedor_subcontratacao_id"] = supplier_id
                supplier_suggested = True

        InventoryBeneficiamentoService._write(client, beneficiamento_id, vals, default_message)

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "peso": weight,
            "qtd_concluida": done_quantity,
            "supplier_id": supplier_id,
            "supplier": supplier_name,
            "supplier_suggested": supplier_suggested,
        }

    ####################################
    #  QUANTIDADE CONCLUÍDA (campo editável)
    ####################################
    #
    #  Grava qtd_concluida no beneficiamento. Só enquanto não há relatório
    #  e o registro não foi concluído: depois disso a quantidade já foi usada
    #  no relatório (subcontratado.consolidado) e na validação do picking.
    #
    ####################################
    @staticmethod
    def update_done_quantity(client: OdooClient, beneficiamento_id: int, done_quantity: float) -> Dict[str, Any]:
        cls = InventoryBeneficiamentoService
        default_message = "Não foi possível gravar a quantidade concluída no Odoo."

        record = cls._read_one(client, beneficiamento_id, ["stage_id", "report_id"], default_message)
        cls._ensure_editable(record, "A quantidade concluída não pode ser alterada depois de gerar o relatório.")

        cls._write(client, beneficiamento_id, {"qtd_concluida": done_quantity}, default_message)
        return {"success": True, "beneficiamento_id": beneficiamento_id, "qtd_concluida": done_quantity}

    ####################################
    #  FORNECEDOR (campo editável)
    ####################################
    #
    #  Lista os fornecedores do res.partner (supplier_rank > 0, o marcador
    #  de fornecedor do Odoo) com busca por nome e grava o escolhido em
    #  fornecedor_subcontratacao_id. O write do beneficiamento no Odoo já
    #  repassa o fornecedor para o partner_id do picking de origem.
    #
    ####################################
    SUPPLIER_SEARCH_LIMIT = 50

    @staticmethod
    def list_suppliers(client: OdooClient, term: str = "") -> Dict[str, Any]:
        domain: List[Tuple[str, str, Any]] = [("supplier_rank", ">", 0)]
        term = (term or "").strip()
        if term:
            domain.append(("name", "ilike", term))

        try:
            partners = client.execute(
                "res.partner",
                "search_read",
                domain,
                fields=["name"],
                order="name asc",
                limit=InventoryBeneficiamentoService.SUPPLIER_SEARCH_LIMIT,
            )
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, "Não foi possível consultar os fornecedores.") from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível consultar os fornecedores.") from error

        return {
            "suppliers": [{"id": partner["id"], "name": partner.get("name") or f"#{partner['id']}"} for partner in partners],
            "limit": InventoryBeneficiamentoService.SUPPLIER_SEARCH_LIMIT,
        }

    @staticmethod
    def update_supplier(client: OdooClient, beneficiamento_id: int, supplier_id: int) -> Dict[str, Any]:
        cls = InventoryBeneficiamentoService
        default_message = "Não foi possível gravar o fornecedor no Odoo."

        record = cls._read_one(client, beneficiamento_id, ["stage_id", "report_id"], default_message)
        cls._ensure_editable(record, "O fornecedor não pode ser alterado depois de gerar o relatório.")

        try:
            partners = client.execute("res.partner", "read", [supplier_id], fields=["name"])
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error
        if not partners:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Fornecedor não encontrado.")

        cls._write(client, beneficiamento_id, {"fornecedor_subcontratacao_id": supplier_id}, default_message)
        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "supplier_id": supplier_id,
            "supplier": partners[0].get("name"),
        }

    ####################################
    #  ADICIONAR VOLUME
    ####################################
    @staticmethod
    def add_volumes(client: OdooClient, beneficiamento_id: int, volumes: int) -> Dict[str, Any]:
        default_message = "Não foi possível gravar os volumes no Odoo."
        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_id, ["stage_id", "report_id"], default_message)
        InventoryBeneficiamentoService._ensure_editable(record, "Os volumes não podem ser alterados depois de gerar o relatório.")

        InventoryBeneficiamentoService._write(client, beneficiamento_id, {"volumes": volumes}, default_message)
        return {"success": True, "beneficiamento_id": beneficiamento_id, "volumes": volumes}

    ####################################
    #  ALERTA DE QUALIDADE
    ####################################
    #
    #  Botão "Alerta de Qualidade" do formulário (visível só na Montagem
    #  de Carga): beneficiamento.action_quality_alert devolve a ação do
    #  formulário quality.alert com os valores padrão (produto, lote,
    #  picking, pedido de venda, vendedor, XML/DANFE, fornecedor e as fotos
    #  do recebimento de qualidade). O alerta é criado com esses valores
    #  somados ao que o usuário preencheu no modal do app.
    #
    ####################################
    QUALITY_PHOTO_FIELDS = ["image4_quality_point", "image5_quality_point", "image6_quality_point"]

    @staticmethod
    def create_quality_alert(client: OdooClient, beneficiamento_id: int, quality_alert_data: Any) -> Dict[str, Any]:
        default_message = "Não foi possível criar o alerta de qualidade."

        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_id, ["stage_id"], default_message)
        stage_id = InventoryBeneficiamentoService._many2one(record.get("stage_id"))[0]
        if stage_id != InventoryBeneficiamentoService.MIX_STAGE_ID:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="O alerta de qualidade só pode ser aberto na Montagem de Carga.",
            )

        try:
            action = client.execute(InventoryBeneficiamentoService.MODEL, "action_quality_alert", [beneficiamento_id])
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        context = action.get("context") if isinstance(action, dict) else None
        vals = {
            key[len("default_"):]: value
            for key, value in (context or {}).items()
            if key.startswith("default_") and value not in (None, False, "")
        }

        vals.update({
            "reprovacao": quality_alert_data.reprovacao,
            "quantidade_nao_conforme": quality_alert_data.quantidade_nao_conforme,
            "descricao_geral": quality_alert_data.descricao_geral,
            "especificado_quality": quality_alert_data.especificado_quality,
            "encontrado_quality": quality_alert_data.encontrado_quality,
            "causas_qa_id": [(6, 0, quality_alert_data.causas_qa_id)],
        })

        # Fotos tiradas no app vão para os campos 4 a 6 (mesma regra das
        # outras etapas); os campos 1 a 3 recebem as fotos do recebimento
        # de qualidade vindas do Odoo.
        photos = [photo.split(",", 1)[-1] for photo in (quality_alert_data.photos or []) if photo]
        for field_name, photo in zip(InventoryBeneficiamentoService.QUALITY_PHOTO_FIELDS, photos):
            vals[field_name] = photo

        try:
            alert_id = client.execute("quality.alert", "create", [vals])
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        if isinstance(alert_id, (list, tuple)):
            alert_id = alert_id[0] if alert_id else None

        return {"success": True, "beneficiamento_id": beneficiamento_id, "quality_alert_id": alert_id}

    ####################################
    #  IMPRIMIR ETIQUETA
    ####################################
    #
    #  Botão "Imprimir Etiqueta": valida o peso (check_peso_picking) e gera
    #  o relatório indufix_custom.action_report_batch_subcontract_label do
    #  batch do beneficiamento. Como nas outras etapas, o Odoo renderiza o
    #  documento para o IoT (iot_render) e o navegador o envia à impressora.
    #
    ####################################
    LABEL_REPORT_XMLID = ("indufix_custom", "action_report_batch_subcontract_label")
    # Mesma impressora das etiquetas das outras etapas.
    LABEL_DEVICE = InventoryService.IOT_LABEL_DEVICE
    _label_report_id: Optional[int] = None

    @staticmethod
    def _get_label_report_id(client: OdooClient) -> int:
        cls = InventoryBeneficiamentoService
        if cls._label_report_id:
            return cls._label_report_id

        module, name = cls.LABEL_REPORT_XMLID
        rows = client.execute(
            "ir.model.data",
            "search_read",
            [("module", "=", module), ("name", "=", name)],
            fields=["res_id"],
            limit=1,
        )
        if not rows or not rows[0].get("res_id"):
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Relatório da etiqueta de beneficiamento não encontrado no Odoo.")

        cls._label_report_id = int(rows[0]["res_id"])
        return cls._label_report_id

    @staticmethod
    def print_label(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        default_message = "Não foi possível gerar a etiqueta no Odoo."

        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_id, ["batch_id"], default_message)
        batch_id = InventoryBeneficiamentoService._many2one(record.get("batch_id"))[0]
        if not batch_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Crie o lote antes de imprimir a etiqueta.")

        # Mesma validação do botão no Odoo (peso informado e sem divergência).
        InventoryBeneficiamentoService._execute_action(
            client,
            InventoryBeneficiamentoService.MODEL,
            "check_peso_picking",
            [beneficiamento_id],
            default_message,
        )

        # Mesmo fluxo das etiquetas das outras etapas (InventoryService.render_iot_label):
        # o Odoo gera o documento e o navegador o envia ao IoT.
        try:
            report_id = InventoryBeneficiamentoService._get_label_report_id(client)
            iot_print = InventoryService.render_iot_label(
                client,
                report_id,
                [batch_id],
                InventoryBeneficiamentoService.LABEL_DEVICE,
            )
        except HTTPException:
            raise
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        return {
            "success": True,
            "message": "Dados da etiqueta gerados para impressão.",
            "beneficiamento_id": beneficiamento_id,
            "batch_id": batch_id,
            **iot_print,
        }

    ####################################
    #  BAIXAR PDF DO RELATÓRIO
    ####################################
    #
    #  O relatório (subcontratado.consolidado) é um ir.actions.report
    #  padrão do Odoo. Ele é renderizado com o mesmo iot_render usado nas
    #  etiquetas, mas sem impressora: do retorno [host, impressora,
    #  documento] só o documento (PDF em base64) é usado, e o app o
    #  entrega ao navegador como download.
    #
    ####################################
    REPORT_MODEL = "subcontratado.consolidado"
    _report_pdf_action_id: Optional[int] = None

    @staticmethod
    def _get_report_pdf_action_id(client: OdooClient) -> int:
        cls = InventoryBeneficiamentoService
        if cls._report_pdf_action_id:
            return cls._report_pdf_action_id

        reports = client.execute(
            "ir.actions.report",
            "search_read",
            [("model", "=", cls.REPORT_MODEL), ("report_type", "=", "qweb-pdf")],
            fields=["id", "name"],
            order="id asc",
            limit=1,
        )
        if not reports:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Nenhum relatório em PDF está cadastrado no Odoo para o Subcontratado Consolidado.",
            )

        cls._report_pdf_action_id = int(reports[0]["id"])
        return cls._report_pdf_action_id

    @staticmethod
    def _decode_document(document: Any) -> bytes:
        """O documento do iot_render chega em base64 (texto, bytes ou xmlrpc Binary)."""
        if isinstance(document, xmlrpc.client.Binary):
            document = document.data
        if isinstance(document, str):
            document = document.encode()
        return base64.b64decode(document)

    @staticmethod
    def download_report_pdf(client: OdooClient, beneficiamento_id: int) -> Tuple[bytes, str]:
        default_message = "Não foi possível gerar o PDF do relatório no Odoo."

        record = InventoryBeneficiamentoService._read_one(client, beneficiamento_id, ["report_id"], default_message)
        report_id, report_name = InventoryBeneficiamentoService._many2one(record.get("report_id"))
        if not report_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Gere o relatório antes de baixar o PDF.")

        try:
            action_id = InventoryBeneficiamentoService._get_report_pdf_action_id(client)
            result = client.execute(
                "ir.actions.report",
                "iot_render",
                action_id,
                [report_id],
                {"device_id": False},
            )
        except HTTPException:
            raise
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        document = result[2] if isinstance(result, (list, tuple)) and len(result) >= 3 else None
        if not document:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não retornou o PDF do relatório.")

        try:
            pdf = InventoryBeneficiamentoService._decode_document(document)
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O PDF do relatório veio em formato inválido.") from error

        # "REL-SUBCON/2026/000005" -> "REL-SUBCON-2026-000005.pdf"
        filename = re.sub(r"[^A-Za-z0-9._-]+", "-", report_name or f"relatorio-{report_id}").strip("-") + ".pdf"
        return pdf, filename

    ####################################
    #  SOLICITAR CORREÇÃO DE PESO
    ####################################
    #
    #  Botão "Alteração de Peso" do formulário (visível com divergência de
    #  peso): beneficiamento.action_criar_ticket_helpdesk_peso apenas repassa
    #  para o picking de origem. Por isso é reaproveitado o mesmo fluxo da
    #  separação (InventoryService.action_corrigir_peso_produto): abre o
    #  ticket de correção de peso no helpdesk e marca o picking de origem
    #  com o marcador 34 (correção solicitada).
    #
    ####################################
    @staticmethod
    def request_weight_correction(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        default_message = "Não foi possível solicitar a correção de peso no Odoo."

        record = InventoryBeneficiamentoService._read_one(
            client,
            beneficiamento_id,
            ["stage_id", "picking_origem_id", "divergencia_peso_picking"],
            default_message,
        )
        stage_id = InventoryBeneficiamentoService._many2one(record.get("stage_id"))[0]
        picking_id = InventoryBeneficiamentoService._many2one(record.get("picking_origem_id"))[0]

        if stage_id != InventoryBeneficiamentoService.MIX_STAGE_ID:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="A correção de peso só pode ser solicitada na Montagem de Carga.")
        if not picking_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Este beneficiamento não possui picking de origem.")
        if not record.get("divergencia_peso_picking"):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Este picking não possui divergência de peso.")

        result = InventoryService.action_corrigir_peso_produto(client, {"picking_id": picking_id})

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "picking_id": picking_id,
            "ticket_id": result.get("ticket_id") if isinstance(result, dict) else None,
        }

    ####################################
    #  LINK DO BENEFICIAMENTO NO ODOO
    ####################################
    #
    #  Mesmo link do formulário do beneficiamento no Odoo (menu, ação e
    #  empresas), apontando para o registro aberto no app e para o Odoo
    #  configurado no ambiente (settings.ODOO_URL).
    #
    ####################################
    ODOO_FORM_MENU_ID = 274
    ODOO_FORM_ACTION_ID = 1999
    ODOO_FORM_COMPANY_IDS = "1%2C6"

    @staticmethod
    def odoo_record_url(beneficiamento_id: int) -> str:
        cls = InventoryBeneficiamentoService
        return (
            f"{settings.ODOO_URL.rstrip('/')}/web#id={beneficiamento_id}"
            f"&menu_id={cls.ODOO_FORM_MENU_ID}&cids={cls.ODOO_FORM_COMPANY_IDS}"
            f"&action={cls.ODOO_FORM_ACTION_ID}&model={cls.MODEL}&view_type=form"
        )

    ####################################
    #  RASCUNHO DA FATURA PELO CAMPO "ref"
    ####################################
    #
    #  A fatura (account.move) é ligada ao picking pelo campo ref. A busca
    #  aceita o nome do picking de origem e o nome do relatório do
    #  beneficiamento (report_id) e fica com a fatura mais recente de cada ref.
    #
    ####################################
    INVOICE_MODEL = "account.move"

    @staticmethod
    def invoice_url(move_id: int) -> str:
        """Link do formulário da fatura no Odoo (mesmos menu e empresas do beneficiamento)."""
        cls = InventoryBeneficiamentoService
        return (
            f"{settings.ODOO_URL.rstrip('/')}/web#id={move_id}"
            f"&cids={cls.ODOO_FORM_COMPANY_IDS}&menu_id={cls.ODOO_FORM_MENU_ID}"
            f"&model={cls.INVOICE_MODEL}&view_type=form"
        )

    @staticmethod
    def _find_invoices_by_ref(client: OdooClient, refs: List[Optional[str]]) -> Dict[str, Tuple[int, Optional[str]]]:
        refs = list(dict.fromkeys(ref for ref in refs if ref))
        if not refs:
            return {}

        try:
            moves = client.execute(
                InventoryBeneficiamentoService.INVOICE_MODEL,
                "search_read",
                [("ref", "in", refs)],
                fields=["ref", "name"],
                order="id desc",
            )
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Não foi possível consultar o rascunho da fatura.") from error

        invoices: Dict[str, Tuple[int, Optional[str]]] = {}
        for move in moves:
            # Ordem decrescente: a primeira de cada ref é a mais recente.
            invoices.setdefault(move.get("ref"), (move["id"], move.get("name") or None))
        return invoices

    ####################################
    #  CRIAR RASCUNHO DA FATURA
    ####################################
    #
    #  Depois de validado (Liberado Para Faturar), o picking de origem é
    #  faturado pelo wizard stock.invoice.onshipping, como no Odoo:
    #
    #      ctx = {'active_ids': pickings.ids, 'active_model': 'stock.picking', ...}
    #      wizard = env['stock.invoice.onshipping'].with_context(ctx).create({})
    #      wizard.open_invoice()
    #
    #  O diário é obrigatório no wizard e não tem valor padrão: usa o diário
    #  de faturamento do beneficiamento (INVOICE_JOURNAL_ID). O agrupamento
    #  fica com o padrão do wizard; para fixá-lo, preencha INVOICE_GROUP.
    #  O rascunho criado aparece no invoice_id do beneficiamento (relacionado
    #  ao picking de origem).
    #
    ####################################
    INVOICE_WIZARD_MODEL = "stock.invoice.onshipping"
    INVOICE_JOURNAL_ID: Optional[int] = 71  # Diário de faturamento do beneficiamento
    INVOICE_GROUP: Optional[str] = None

    @staticmethod
    def create_invoice_draft(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        cls = InventoryBeneficiamentoService
        default_message = "Não foi possível criar o rascunho da fatura no Odoo."

        record = cls._read_one(client, beneficiamento_id, ["stage_id", "picking_origem_id", "report_id", "invoice_id"], default_message)
        stage_id = cls._many2one(record.get("stage_id"))[0]
        picking_id, picking_name = cls._many2one(record.get("picking_origem_id"))
        report_name = cls._many2one(record.get("report_id"))[1]
        invoice_id, invoice_name = cls._many2one(record.get("invoice_id"))

        if stage_id != cls.RELEASED_STAGE_ID:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="O rascunho da fatura só pode ser criado em Liberado Para Faturar.")
        if not picking_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Este beneficiamento não possui picking de origem.")

        def find_invoice() -> Optional[Tuple[int, Optional[str]]]:
            invoices = cls._find_invoices_by_ref(client, [picking_name, report_name])
            return invoices.get(picking_name) or invoices.get(report_name)

        existing = find_invoice()
        if existing:
            invoice_id, invoice_name = existing
        if invoice_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"O rascunho da fatura já foi criado ({invoice_name or invoice_id}).")

        context: Dict[str, Any] = {
            "active_ids": [picking_id],
            "active_id": picking_id,
            "active_model": "stock.picking",
        }
        if cls.INVOICE_JOURNAL_ID:
            context["default_journal_id"] = cls.INVOICE_JOURNAL_ID
        if cls.INVOICE_GROUP:
            context["default_group"] = cls.INVOICE_GROUP

        try:
            wizard_id = client.execute(cls.INVOICE_WIZARD_MODEL, "create", [{}], context=context)
            if isinstance(wizard_id, (list, tuple)):
                wizard_id = wizard_id[0] if wizard_id else None
            if not wizard_id:
                raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não conseguiu abrir o wizard de faturamento.")

            try:
                client.execute(cls.INVOICE_WIZARD_MODEL, "open_invoice", [wizard_id], context=context)
            except xmlrpc.client.Fault as error:
                # A ação pode executar e só falhar ao serializar o retorno.
                if "cannot marshal" not in str(error.faultString or ""):
                    raise
        except HTTPException:
            raise
        except xmlrpc.client.Fault as error:
            raise cls._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        # Link do rascunho da fatura (account.move ligado ao picking pelo ref).
        # Se não for encontrado, o link cai no beneficiamento.
        invoice = find_invoice()
        if invoice:
            invoice_id, invoice_name = invoice
        else:
            record = cls._read_one(client, beneficiamento_id, ["invoice_id"], default_message)
            invoice_id, invoice_name = cls._many2one(record.get("invoice_id"))

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "picking_id": picking_id,
            "invoice_id": invoice_id,
            "invoice_name": invoice_name,
            "invoice_found": bool(invoice),
            "odoo_url": cls.invoice_url(invoice[0]) if invoice else cls.odoo_record_url(beneficiamento_id),
        }

    ####################################
    #  CONSULTAR BENEFICIAMENTO
    ####################################
    #
    #  Botão "Consulte" do formulário do beneficiamento:
    #  beneficiamento.action_consulte_informacao_subcontratacao. Conforme o
    #  local do picking de origem, o Odoo monta a consulta de beneficiamento
    #  ("STO") ou de conserto ("Consertar") e devolve o texto em
    #  context.default_message (wizard notification.message.wizard).
    #
    #  Não é a ação 1891 do stock.picking: aquela é a consulta do
    #  recebimento qualidade e traz outras informações.
    #
    ####################################
    @staticmethod
    def consult(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        default_message = "Não foi possível consultar o beneficiamento no Odoo."

        try:
            action = client.execute(
                InventoryBeneficiamentoService.MODEL,
                "action_consulte_informacao_subcontratacao",
                [beneficiamento_id],
            )
        except xmlrpc.client.Fault as error:
            # Local do picking sem "STO" nem "Consertar": o método não retorna nada.
            if "cannot marshal" not in str(error.faultString or ""):
                raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
            action = None
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        context = action.get("context") if isinstance(action, dict) else None
        message = (context or {}).get("default_message") if isinstance(context, dict) else None

        if not message:
            return {
                "success": True,
                "beneficiamento_id": beneficiamento_id,
                "action_name": "Consulte Beneficiamento",
                "fields": [],
                "message": "O Odoo não retornou informações de consulta para este beneficiamento.",
            }

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "action_name": action.get("name") or "Consulte Beneficiamento",
            # Mesmo formato da consulta do recebimento qualidade: o campo
            # "message" é exibido sem título e cada "Rótulo: valor" vira uma linha.
            "fields": [{"name": "message", "label": "Consulte", "value": str(message)}],
        }
