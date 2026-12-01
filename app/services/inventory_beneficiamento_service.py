"""Serviço da etapa de beneficiamento.

Diferente das demais etapas do inventário, o beneficiamento não é um
``stock.picking``: os registros vêm do modelo ``beneficiamento`` do Odoo
(módulo ``indufix_custom``) e são organizados em um kanban pelo campo
``stage_id`` (``beneficiamento.stage``).

O serviço herda o ``InventoryService`` para reaproveitar os utilitários e
manter o mesmo contrato usado pelo router (``list_stage_records`` devolve
``{"picking_type_id", "records"}``), acrescentando as colunas do kanban.
"""

import json
import re
import uuid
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
                # O kanban não tem conclusão: o registro só muda de coluna.
                "validated": False,
            })

        return {
            "picking_type_id": picking_type_id,
            "stages": stages,
            "records": records,
        }

    ####################################
    #  ERROS DO ODOO
    ####################################
    #
    #  UserError/ValidationError do Odoo (ex.: "Necessário informar o peso
    #  do item") viram 400 com a mensagem original, para o usuário ver o
    #  motivo. Qualquer outra falha vira 502 com a mensagem padrão.
    #
    ####################################
    @staticmethod
    def _odoo_error(error: xmlrpc.client.Fault, default_message: str) -> HTTPException:
        match = re.search(r"(?:UserError|ValidationError): (.+)", str(error.faultString or ""))
        if match:
            return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=match.group(1).strip())
        return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message)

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
    #  MISTURAR MATERIAL — OPÇÕES DO MODAL
    ####################################
    #
    #  Reproduz o wizard "Misturar Material" (batch.wizard): os fornecedores
    #  são os que têm beneficiamentos na Montagem de Carga (stage_id 2) e os
    #  itens são os beneficiamentos desse estágio ainda sem relatório
    #  (report_id vazio), filtrados no frontend pelo fornecedor escolhido.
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
    ]

    @staticmethod
    def list_mix_options(client: OdooClient, beneficiamento_id: int) -> Dict[str, Any]:
        try:
            candidates = client.execute(
                InventoryBeneficiamentoService.MODEL,
                "search_read",
                [
                    ("stage_id", "=", InventoryBeneficiamentoService.MIX_STAGE_ID),
                    ("report_id", "=", False),
                ],
                fields=InventoryBeneficiamentoService.MIX_FIELDS,
                order="name asc, id asc",
            )
            if not any(candidate["id"] == beneficiamento_id for candidate in candidates):
                candidates += client.execute(
                    InventoryBeneficiamentoService.MODEL,
                    "read",
                    [beneficiamento_id],
                    fields=InventoryBeneficiamentoService.MIX_FIELDS,
                )
        except (KeyError, OSError, xmlrpc.client.Error) as error:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Não foi possível consultar os itens para misturar.",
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

    @staticmethod
    def mix_material(client: OdooClient, supplier_id: int, beneficiamento_ids: List[int]) -> Dict[str, Any]:
        default_message = "Não foi possível misturar o material no Odoo."

        try:
            # Mesmo domínio do wizard no Odoo: todos os itens precisam ser do fornecedor escolhido.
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
                InventoryBeneficiamentoService.MIX_WIZARD_MODEL,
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
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não conseguiu abrir o wizard de mistura de material.")

        InventoryBeneficiamentoService._execute_action(
            client,
            InventoryBeneficiamentoService.MIX_WIZARD_MODEL,
            "action_create_batch",
            [wizard_id],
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
            ["fornecedor_subcontratacao_id", "subcontratacao_id"],
            default_message,
        )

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
    #  ADICIONAR VOLUME
    ####################################
    @staticmethod
    def add_volumes(client: OdooClient, beneficiamento_id: int, volumes: int) -> Dict[str, Any]:
        InventoryBeneficiamentoService._write(
            client,
            beneficiamento_id,
            {"volumes": volumes},
            "Não foi possível gravar os volumes no Odoo.",
        )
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
    LABEL_DEVICE = "Qualidade - Argox OS-214EX PPLA"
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

        try:
            report_id = InventoryBeneficiamentoService._get_label_report_id(client)
            result = client.execute(
                "ir.actions.report",
                "iot_render",
                report_id,
                [batch_id],
                {"device_id": InventoryBeneficiamentoService.LABEL_DEVICE},
            )
        except HTTPException:
            raise
        except xmlrpc.client.Fault as error:
            raise InventoryBeneficiamentoService._odoo_error(error, default_message) from error
        except (OSError, xmlrpc.client.Error) as error:
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=default_message) from error

        if not isinstance(result, (list, tuple)) or len(result) < 3 or not all(result[:3]):
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="O Odoo não retornou os dados da impressora para a etiqueta.")

        iot_host, device_identifier, document = result[0], result[1], result[2]
        session_id = str(uuid.uuid4())

        return {
            "success": True,
            "beneficiamento_id": beneficiamento_id,
            "batch_id": batch_id,
            "session_id": session_id,
            "iot_url": f"https://{iot_host}/hw_drivers/action",
            "payload": {
                "params": {
                    "data": json.dumps({"document": document}),
                    "device_identifier": device_identifier,
                    "session_id": session_id,
                }
            },
        }
